"""Atomic snapshots for a small collection. Scope is chosen by the authenticated host."""
import json
import re
import sqlite3
from contextlib import closing
from hashlib import sha256
from math import hypot, isfinite, sumprod
from pathlib import Path

from langchain_core.embeddings import Embeddings
from pydantic import BaseModel, ConfigDict, Field


class DocumentSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: str = Field(pattern=r"^[a-z0-9_-]+$")
    scope: str | None = Field(min_length=1, max_length=128)  # null marks a shared document
    title: str = Field(min_length=1, max_length=120)
    version: str = Field(min_length=1, max_length=48)
    file: str


class IndexUnavailable(Exception):
    pass


def unit(vector):
    length = hypot(*vector)
    if not isfinite(length) or length == 0:
        raise ValueError("Invalid embedding.")
    return [x / length for x in vector]


class PassageIndex:
    def __init__(self, path: Path, embeddings: Embeddings, embedding_id: str):
        self.path = path
        self.embeddings = embeddings
        self.embedding_id = embedding_id

    def import_manifest(self, manifest: Path):
        """Replace the entire approved corpus, including removals, in one commit."""
        rows = []
        seen = set()
        for item in json.loads(manifest.read_text(encoding="utf-8")):
            doc = DocumentSpec.model_validate(item)
            if doc.id in seen:
                raise ValueError("Duplicate document ID.")
            seen.add(doc.id)
            path = (manifest.parent / doc.file).resolve()
            if not path.is_relative_to(manifest.parent.resolve()):
                raise ValueError("Document outside the corpus directory.")
            parts = re.split(r"^## (.+)$", path.read_text(encoding="utf-8"), flags=re.MULTILINE)
            if parts[0].strip() or len(parts) < 3:
                raise ValueError("Documents must start with a level-two section heading.")
            for n in range(1, len(parts), 2):
                body = parts[n + 1].strip()
                if not 1 <= len(body) <= 1600:
                    raise ValueError("Each section needs 1–1600 characters.")
                heading = parts[n].strip()
                if not 1 <= len(heading) <= 160:
                    raise ValueError("Each heading needs 1–160 characters.")
                rows.append((f"{doc.id}/{(n + 1) // 2}", doc.scope, doc.title, doc.version, heading, body))
        if not 1 <= len(rows) <= 256:
            raise ValueError("Supply 1–256 sections.")
        digest = sha256(json.dumps([self.embedding_id, rows], ensure_ascii=False).encode()).hexdigest()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=10)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS answer_snapshot (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT, model TEXT);
                CREATE TABLE IF NOT EXISTS answer_passages (
                    id TEXT PRIMARY KEY, scope TEXT, title TEXT, version TEXT, section TEXT,
                    body TEXT, vector TEXT);
            """)
            prior = db.execute("SELECT digest FROM answer_snapshot").fetchone()
            if prior == (digest,):
                return len(rows)
            vectors = self.embeddings.embed_documents([f"{r[4]}\n{r[5]}" for r in rows])
            entries = [(*row, json.dumps(unit(vec))) for row, vec in zip(rows, vectors, strict=True)]
            if len({len(v) for v in vectors}) != 1:
                raise ValueError("Embedding dimensions differ.")
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT digest FROM answer_snapshot").fetchone()
            if current != prior and current != (digest,):
                raise RuntimeError("Another import finished first. Retry with the current manifest.")
            db.execute("DELETE FROM answer_passages")
            db.executemany("INSERT INTO answer_passages VALUES (?,?,?,?,?,?,?)", entries)
            db.execute("INSERT OR REPLACE INTO answer_snapshot VALUES (1,?,?)", (digest, self.embedding_id))
            db.commit()
        return len(rows)

    def retrieve(self, scope: str, question: str):
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='answer_snapshot'").fetchone():
                raise IndexUnavailable()
            snapshot = db.execute("SELECT model FROM answer_snapshot").fetchone()
            if not snapshot or snapshot["model"] != self.embedding_id:
                raise IndexUnavailable()
            rows = db.execute("SELECT * FROM answer_passages WHERE scope=? OR scope IS NULL ORDER BY id", (scope,)).fetchall()
        if not rows:
            return []
        query = unit(self.embeddings.embed_query(question))
        ranked = sorted(rows, key=lambda r: sumprod(query, json.loads(r["vector"])), reverse=True)
        return [{k: r[k] for k in ("id", "title", "version", "section", "body")} for r in ranked[:4]]

