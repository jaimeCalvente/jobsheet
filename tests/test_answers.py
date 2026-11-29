import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
from test_portal import sign_in

import answers_adapter
from app import create_app
from evaluation.run import CASES
from scope_answers.index import IndexUnavailable, PassageIndex
from scope_answers.workflow import Claim, Draft, build_workflow


class Embeddings:
    def embed_documents(self, texts):
        return [[1.0, 0.0] for _ in texts]

    def embed_query(self, _text):
        return [1.0, 0.0]


@pytest.fixture
def index(tmp_path):
    return PassageIndex(tmp_path / "index.db", Embeddings(), "test")


def test_scoped_retrieval_and_atomic_replacement(index, tmp_path):
    (tmp_path / "doc.md").write_text("## Term\nThe current term is 40 days.")
    specs = [{"id": name, "scope": scope, "title": name, "version": "1", "file": "doc.md"}
             for name, scope in [("first", "a"), ("second", "b"), ("shared", None)]]
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps(specs))
    assert index.import_manifest(manifest) == 3
    assert {p["id"] for p in index.retrieve("a", "term")} == {"first/1", "shared/1"}
    good = index.embeddings
    index.embeddings = Mock()
    index.embeddings.embed_documents.side_effect = TimeoutError
    assert index.import_manifest(manifest) == 3
    specs.pop(0)
    specs[0]["version"] = "2"
    manifest.write_text(json.dumps(specs))
    with pytest.raises(TimeoutError):
        index.import_manifest(manifest)
    index.embeddings = good
    assert len(index.retrieve("a", "term")) == 2
    index.import_manifest(manifest)
    assert [p["id"] for p in index.retrieve("a", "term")] == ["shared/1"]
    assert index.retrieve("b", "term")[0]["version"] == "2"
    index.embedding_id = "other"
    with pytest.raises(IndexUnavailable):
        index.retrieve("a", "term")


@pytest.mark.parametrize("source,quote,status", [
    ("doc/1", "Includes two rounds.", "answered"), ("foreign/1", "Includes two rounds.", "unverified"),
    ("doc/1", "two rounds", "unverified"),
    ("doc/1", "five rounds", "unverified"), ("", "", "insufficient")])
def test_graph_validates_all_claims(source, quote, status):
    model = Mock()
    claims = [Claim(source_id=source, quote=quote)] if source else []
    model.with_structured_output.return_value.invoke.return_value = {
        "parsed": Draft(claims=claims), "raw": AIMessage(content="")}
    index = Mock()
    index.retrieve.return_value = [{"id": "doc/1", "title": "Scope", "section": "Limit",
                                   "version": "1", "body": "Includes two rounds."}]
    state = build_workflow(index, model).invoke({"scope": "allowed", "question": "How many?"})
    assert state["result"]["status"] == status
    assert bool(state["result"]["claims"]) == (status == "answered")
    index.retrieve.assert_called_once_with("allowed", "How many?")


def test_concurrent_reimport_preserves_latest_commit(index, tmp_path):
    def manifest(name, text):
        (tmp_path / f"{name}.md").write_text("## Term\n" + text)
        path = tmp_path / f"{name}.json"
        path.write_text(json.dumps([{"id": "terms", "scope": "site", "title": "Terms",
                                     "version": name, "file": f"{name}.md"}]))
        return path

    index.import_manifest(manifest("original", "The original term."))
    started, resume = Event(), Event()

    class SlowEmbeddings(Embeddings):
        def embed_documents(self, texts):
            started.set()
            assert resume.wait(timeout=5)
            return super().embed_documents(texts)

    slow = PassageIndex(index.path, SlowEmbeddings(), "test")
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(slow.import_manifest, manifest("earlier", "An intervening revision."))
        try:
            assert started.wait(timeout=5)
            assert index.retrieve("site", "term")[0]["version"] == "original"
            index.import_manifest(manifest("latest", "The approved revision."))
        finally:
            resume.set()
        with pytest.raises(RuntimeError, match="Another import"):
            pending.result(timeout=5)
    assert index.retrieve("site", "term")[0]["version"] == "latest"


def test_empty_scope_skips_model():
    index, model = Mock(), Mock()
    index.retrieve.return_value = []
    state = build_workflow(index, model).invoke({"scope": "empty", "question": "Any terms?"})
    assert state["result"] == {"status": "insufficient", "claims": []}
    model.with_structured_output.return_value.invoke.assert_not_called()


def test_answers_endpoint_auth_and_failures(tmp_path, monkeypatch):
    workflow = Mock()
    monkeypatch.setattr(answers_adapter, "make_workflow", lambda _: workflow)
    app = create_app(tmp_path / "portal.db")
    body = {"client_id": 1, "question": "Are extra changes covered?"}
    with TestClient(app) as client:
        assert client.post("/api/answers", json=body).status_code == 401
        sign_in(client, "viewer")
        assert client.post("/api/answers", json=body, headers={"X-CSRF-Token": "invalid"}).status_code == 403
        assert client.post("/api/answers", json={**body, "client_id": 100}).status_code == 404
        assert client.post("/api/answers", json={**body, "scope": "all"}).status_code == 422
        assert client.post("/api/answers", json={**body, "question": " " * 10}).status_code == 422
        workflow.invoke.assert_not_called()
        workflow.invoke.side_effect = TimeoutError("private data")
        error = client.post("/api/answers", json=body)
        assert error.status_code == 503 and "private data" not in error.text
        workflow.invoke.side_effect = None
        workflow.invoke.return_value = {"result": {"status": "insufficient", "claims": []}}
        for _ in range(7):
            assert client.post("/api/answers", json=body).json()["status"] == "insufficient"
        workflow.invoke.assert_called_with({"scope": "1", "question": body["question"]})
        assert client.post("/api/answers", json=body).status_code == 429


def test_evaluation_labels_use_visible_real_sections(index):
    index.import_manifest(answers_adapter.MANIFEST)
    assert len({c["id"] for c in CASES}) == len(CASES) == 30
    with closing(sqlite3.connect(index.path)) as db:
        for case in CASES:
            visible = dict(db.execute("SELECT id, body FROM answer_passages WHERE scope=? OR scope IS NULL", (case["scope"],)))
            assert set(case["sources"]) <= visible.keys()
            assert bool(case["sources"]) == bool(case["checks"])

