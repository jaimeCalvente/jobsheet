"""Jobsheet: one local, shared task register with real viewer/admin permissions."""
import hashlib
import os
import secrets
import sqlite3
import sys
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from threading import Lock
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

from answers_adapter import attach_answers
from quoting import SCHEMA as QUOTING_SCHEMA
from quoting import attach_quoting, seed_quoting
from support import SCHEMA, attach_support, seed_accounts, seed_tickets

ROOT = Path(__file__).parent
COOKIE = "jobsheet_session"
SESSION_SECONDS = 8 * 60 * 60
STATUSES = ("todo", "doing", "waiting", "done")


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 600_000).hex()


class Login(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=128)


class TaskInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    client_id: int = Field(ge=1)
    title: str = Field(min_length=3, max_length=120)
    owner: str = Field(min_length=2, max_length=50)
    due_date: date
    status: Literal["todo", "doing", "waiting", "done"] = "todo"
    notes: str = Field(default="", max_length=1500)


class TaskUpdate(TaskInput):
    version: int = Field(ge=1)


def seed(db, *, preserve_clients=False):
    clients = [
        (1, "Dunmore Hotel", "DH", "Independent hospitality", "Carol Nwosu", "Brand refresh & booking website"),
        (2, "Bhatti Homeware", "BH", "Home & lifestyle", "Imran Bhatti", "Seasonal product launch"),
        (3, "Lomax Architects", "LA", "Architecture practice", "Paul Lomax", "Project portfolio & enquiry flow"),
        (4, "Kirkby Books", "KB", "Independent publisher", "Bev Crossley", "Newsletter & editorial website"),
    ]
    if not preserve_clients:
        db.executemany("INSERT INTO clients VALUES (?,?,?,?,?,?)", clients)
    day = date.today()
    tasks = [
        (1, "Prepare the homepage direction", "Janet", 1, "doing", "Present two layout directions, with the booking enquiry as the primary action. Keep the proposal to three pages."),
        (2, "Review the spring product copy", "Darren", 0, "waiting", "Waiting for the client's comments on the product descriptions. Follow up before preparing the catalogue."),
        (3, "Connect the enquiry form", "Asif", 2, "todo", "Add validation and a clear confirmation state. Use synthetic submissions during review."),
        (1, "Collect the room photography", "Janet", 3, "todo", "Confirm the image shortlist and request consistent landscape crops for the room pages."),
        (4, "Check the newsletter sign-up", "Asif", -1, "doing", "Review keyboard navigation, field labels and the success message. No mailing provider is connected in this demo."),
        (2, "Send the catalogue proof", "Darren", 5, "todo", "Prepare the final review checklist and export the draft for approval."),
        (3, "Approve the project shortlist", "Janet", -2, "done", "Six projects selected. The client has approved the order for the portfolio."),
        (4, "Outline the editorial pages", "Darren", -3, "done", "Agreed the structure for stories, contributors and the archive."),
    ]
    now = datetime.now(UTC).isoformat()
    db.executemany("INSERT INTO tasks(client_id,title,owner,due_date,status,notes,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)",
                   [(c, t, o, (day + timedelta(days=d)).isoformat(), s, n, now, "Sample setup") for c, t, o, d, s, n in tasks])


def create_app(db_path=None, *, support_enabled=None):
    if support_enabled is None:
        support_enabled = os.getenv("SUPPORT_DESK", "false").lower() == "true"
    cookie = "jobsheet_support_session" if support_enabled else COOKIE
    path = Path(db_path or os.getenv("DB_PATH", ROOT / "data" / "portal.db"))
    path.parent.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def database():
        conn = sqlite3.connect(path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            yield conn
        finally:
            if conn.in_transaction:
                conn.rollback()
            conn.close()

    with database() as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE,
                salt TEXT NOT NULL, password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('viewer','admin')));
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id),
                csrf TEXT NOT NULL, expires_at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS clients (
                id INTEGER PRIMARY KEY, name TEXT NOT NULL, initials TEXT NOT NULL,
                sector TEXT NOT NULL, contact TEXT NOT NULL, brief TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS tasks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                client_id INTEGER NOT NULL REFERENCES clients(id), title TEXT NOT NULL,
                owner TEXT NOT NULL, due_date TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('todo','doing','waiting','done')),
                notes TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
        """)
        db.executescript(SCHEMA)
        db.executescript(QUOTING_SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM users LIMIT 1").fetchone():
            for username, password in [("viewer", "view-demo-2026"), ("admin", "edit-demo-2026")]:
                salt = secrets.token_hex(16)
                db.execute("INSERT INTO users(username,salt,password_hash,role) VALUES (?,?,?,?)",
                           (username, salt, password_hash(password, salt), username))
            seed(db)
        if support_enabled:
            seed_accounts(db, password_hash)
            seed_tickets(db)
        seed_quoting(db)
        db.commit()

    app = FastAPI(title="Jobsheet local portal", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.database = database
    attempts = defaultdict(deque)
    lock = Lock()

    def limit(key, maximum):
        now = time.monotonic()
        with lock:
            for stale in list(attempts):
                if not attempts[stale] or attempts[stale][-1] < now - 60:
                    del attempts[stale]
            hits = attempts[key]
            while hits and hits[0] < now - 60:
                hits.popleft()
            if len(hits) >= maximum:
                raise HTTPException(429, "Too many attempts. Try again in one minute.")
            hits.append(now)

    @app.middleware("http")
    async def boundary(request: Request, call_next):
        if request.url.hostname not in {"127.0.0.1", "localhost", "testserver"}:
            return JSONResponse({"detail": "Local access only."}, status_code=403)
        if request.method in {"POST", "PATCH"}:
            if request.headers.get("origin", str(request.base_url).rstrip("/")) != str(request.base_url).rstrip("/") or request.headers.get("sec-fetch-site") == "cross-site":
                return JSONResponse({"detail": "Cross-origin changes are not accepted."}, status_code=403)
            if request.headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse({"detail": "Send application/json."}, status_code=415)
            body = bytearray()
            body_limit = 625_000 if request.url.path == "/api/quoting/imports" else 8192
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > body_limit:
                    message = "Choose a CSV of up to 100 KB." if body_limit > 8192 else "Request exceeds 8 KiB."
                    return JSONResponse({"detail": message}, status_code=413)
            request._body = bytes(body)
        response = await call_next(request)
        response.headers.update({
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY",
            "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
        })
        return response

    @app.exception_handler(sqlite3.Error)
    async def storage_error(_request, _error):
        return JSONResponse({"detail": "Storage unavailable. Please retry."}, status_code=503)

    def session(request: Request):
        with database() as db:
            row = db.execute(
                """SELECT s.*,u.username,u.role,m.client_id FROM sessions s
                   LEFT JOIN users u ON u.id=s.user_id LEFT JOIN client_accounts m ON m.user_id=u.id
                   WHERE s.id=? AND s.expires_at>?""",
                (request.cookies.get(cookie, ""), time.time()),
            ).fetchone()
        if not row:
            raise HTTPException(401, "Your session has expired. Sign in again.")
        if request.method != "GET":
            if not secrets.compare_digest(request.headers.get("x-csrf-token", "").encode(), row["csrf"].encode()):
                raise HTTPException(403, "Session token mismatch. Reload the page.")
            limit("change:" + row["id"], 60)
        return dict(row)

    def signed_in(user=Depends(session)):
        if not user["user_id"]:
            raise HTTPException(401, "Sign in to view the register.")
        return user

    def staff(user=Depends(signed_in)):
        if user["client_id"] is not None:
            raise HTTPException(403, "Studio access is required.")
        return user

    def admin(user=Depends(staff)):
        if user["role"] != "admin":
            raise HTTPException(403, "Viewer accounts have read-only studio access.")
        return user

    def new_session(response, user_id=None, old_id=None):
        sid, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM sessions WHERE expires_at<? OR id=?", (time.time(), old_id or ""))
            if db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] >= 200:
                raise HTTPException(429, "Local session limit reached. Try again later.")
            db.execute("INSERT INTO sessions VALUES (?,?,?,?)", (sid, user_id, csrf, time.time() + SESSION_SECONDS))
            db.commit()
        response.set_cookie(cookie, sid, httponly=True, samesite="strict", max_age=SESSION_SECONDS,
                            secure=os.getenv("COOKIE_SECURE", "false") == "true")
        return csrf

    @app.get("/api/session")
    def current(request: Request, response: Response):
        try:
            user = session(request)
            return session_payload(user["csrf"], user if user["user_id"] else None)
        except HTTPException as e:
            if e.status_code != 401:
                raise
        limit("session:" + request.client.host, 40)
        return session_payload(new_session(response), None)

    def session_payload(csrf, user):
        return {
            "csrf": csrf,
            "support_enabled": support_enabled,
            "user": {"username": user["username"], "role": "client" if user["client_id"] else user["role"]}
            if user else None,
        }

    @app.post("/api/login")
    def login(body: Login, request: Request, response: Response, previous=Depends(session)):
        limit("login:" + request.client.host, 20)
        with database() as db:
            user = db.execute(
                """SELECT u.*,m.client_id FROM users u LEFT JOIN client_accounts m ON m.user_id=u.id
                   WHERE u.username=?""",
                (body.username,),
            ).fetchone()
        candidate = password_hash(body.password, user["salt"] if user else "0" * 32)
        if not user or not secrets.compare_digest(candidate, user["password_hash"]) or (user["client_id"] and not support_enabled):
            raise HTTPException(401, "Username or password is incorrect.")
        return session_payload(new_session(response, user["id"], previous["id"]), user)

    @app.post("/api/logout")
    def logout(response: Response, user=Depends(session)):
        with database() as db:
            db.execute("DELETE FROM sessions WHERE id=?", (user["id"],))
        response.delete_cookie(cookie)
        return {"ok": True}

    @app.get("/api/register")
    def register(_user=Depends(staff)):
        with database() as db:
            db.execute("BEGIN")
            clients = [dict(r) for r in db.execute("SELECT * FROM clients ORDER BY id")]
            tasks = [dict(r) for r in db.execute("SELECT * FROM tasks ORDER BY due_date,id")]
        return {"clients": clients, "tasks": tasks, "counts": {s: sum(t["status"] == s for t in tasks) for s in STATUSES}}

    def save(body, user, task_id=None):
        now = datetime.now(UTC).isoformat()
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM clients WHERE id=?", (body.client_id,)).fetchone():
                raise HTTPException(422, "Choose an existing client.")
            values = (body.client_id, body.title, body.owner, body.due_date.isoformat(), body.status, body.notes, now, user["username"])
            if task_id is None:
                if db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] >= 200:
                    raise HTTPException(409, "This small demo is limited to 200 tasks.")
                task_id = db.execute("INSERT INTO tasks(client_id,title,owner,due_date,status,notes,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)", values).lastrowid
            else:
                if not db.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone():
                    raise HTTPException(404, "Task not found.")
                updated = db.execute("UPDATE tasks SET client_id=?,title=?,owner=?,due_date=?,status=?,notes=?,updated_at=?,updated_by=?,version=version+1 WHERE id=? AND version=?", (*values, task_id, body.version))
                if not updated.rowcount:
                    raise HTTPException(409, "This task changed in another session. Refresh the register before editing again.")
            result = dict(db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone())
            db.commit()
            return result

    @app.post("/api/tasks", status_code=201)
    def create_task(body: TaskInput, user=Depends(admin)):
        return save(body, user)

    @app.patch("/api/tasks/{task_id}")
    def edit_task(task_id: int, body: TaskUpdate, user=Depends(admin)):
        return save(body, user, task_id)

    ask_scope = attach_answers(app, path, database, staff, limit)
    if support_enabled:
        attach_support(app, database, signed_in, staff, admin, ask_scope)
    attach_quoting(app, database, staff, admin)

    @app.get("/health")
    def health():
        with database() as db:
            db.execute("SELECT id FROM users LIMIT 1").fetchone()
        return {"status": "ok", "mode": "local synthetic demonstration"}

    @app.get("/")
    @app.get("/quoting")
    @app.get("/quoting/customer/{quote_id}/{revision}")
    def home():
        return FileResponse(ROOT / "dist" / "index.html")

    if (ROOT / "dist").exists():
        app.mount("/", StaticFiles(directory=ROOT / "dist"), name="frontend")
    return app


app = create_app()

if __name__ == "__main__":
    if sys.argv[1:] != ["reset", "--yes"]:
        raise SystemExit("Usage: python app.py reset --yes (restores demo records and signs everyone out)")
    with app.state.database() as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM sessions")
        db.execute("DELETE FROM tasks")
        seed(db, preserve_clients=True)
        if os.getenv("SUPPORT_DESK", "false").lower() == "true":
            db.execute("DELETE FROM tickets")
            seed_tickets(db)
        db.commit()
    print("Restored the fictional workspace. All sessions signed out.")
