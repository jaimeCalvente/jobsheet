import os
import sqlite3
import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import date

import pytest
from fastapi.testclient import TestClient

from app import COOKIE, ROOT, create_app


@pytest.fixture
def portal(tmp_path):
    path = tmp_path / "portal.db"
    return create_app(path), path


def sign_in(client, role="admin"):
    anonymous = client.get("/api/session").json()
    old_cookie = client.cookies[COOKIE]
    response = client.post("/api/login", json={"username": role, "password": "edit-demo-2026" if role == "admin" else "view-demo-2026"}, headers={"X-CSRF-Token": anonymous["csrf"]})
    assert response.status_code == 200
    assert client.cookies[COOKIE] != old_cookie
    client.headers["X-CSRF-Token"] = response.json()["csrf"]
    return response.json()


def draft(**kwargs):
    return {"client_id": 1, "title": "Review fictional homepage", "owner": "Demo team", "due_date": date.today().isoformat(), "status": "todo", "notes": "Only synthetic details.", **kwargs}


def editable(task):
    return {key: task[key] for key in ["client_id", "title", "owner", "due_date", "status", "notes", "version"]}


def test_authentication_rotation_logout_and_password_storage(portal):
    app, path = portal
    with TestClient(app) as client:
        assert client.get("/api/register").status_code == 401
        anon = client.get("/api/session")
        assert "HttpOnly" in anon.headers["set-cookie"]
        assert "SameSite=strict" in anon.headers["set-cookie"]
        assert client.post("/api/login", json={"username": "admin", "password": "wrong"}, headers={"X-CSRF-Token": anon.json()["csrf"]}).status_code == 401
        sign_in(client)
        cookie = client.cookies[COOKIE]
        assert client.post("/api/logout", json={}).status_code == 200
        client.cookies.set(COOKIE, cookie)
        assert client.get("/api/register").status_code == 401
    with sqlite3.connect(path) as db:
        rows = db.execute("SELECT salt,password_hash FROM users").fetchall()
        assert len(rows) == 2 and rows[0][0] != rows[1][0]
        assert all(len(salt) == 32 and len(hashed) == 64 for salt, hashed in rows)


def test_viewer_cannot_mutate_even_with_valid_csrf(portal):
    app, _ = portal
    with TestClient(app) as viewer:
        sign_in(viewer, "viewer")
        before = viewer.get("/api/register").json()
        assert len(before["clients"]) == 4
        assert viewer.post("/api/tasks", json=draft()).status_code == 403
        task = before["tasks"][0]
        assert viewer.patch(f'/api/tasks/{task["id"]}', json={**editable(task), "status": "done"}).status_code == 403
        assert viewer.get("/api/register").json() == before


def test_admin_create_edit_persist_and_counts(portal):
    app, path = portal
    with TestClient(app) as admin:
        sign_in(admin)
        created = admin.post("/api/tasks", json=draft())
        assert created.status_code == 201
        task = created.json()
        updated = admin.patch(f'/api/tasks/{task["id"]}', json={**editable(task), "status": "done", "notes": "Approved."})
        assert updated.status_code == 200
        assert updated.json()["version"] == 2
    with TestClient(create_app(path)) as viewer:
        sign_in(viewer, "viewer")
        register = viewer.get("/api/register").json()
        assert len(register["tasks"]) == 9
        saved = next(t for t in register["tasks"] if t["id"] == task["id"])
        assert saved["notes"] == "Approved." and saved["status"] == "done"
        assert register["counts"] == {s: sum(t["status"] == s for t in register["tasks"]) for s in ("todo", "doing", "waiting", "done")}


def test_csrf_origin_and_input_bounds(portal):
    app, _ = portal
    with TestClient(app) as client:
        sign_in(client)
        assert client.post("/api/tasks", json=draft(), headers={"X-CSRF-Token": "wrong"}).status_code == 403
        assert client.post("/api/tasks", json=draft(), headers={"Origin": "https://untrusted.example"}).status_code == 403
        assert client.post("/api/tasks", json=draft(), headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
        assert client.post("/api/tasks", json=draft(notes="a" * 9000)).status_code == 413
        assert client.post("/api/tasks", content="not json", headers={"Content-Type": "text/plain"}).status_code == 415
        for invalid in [draft(title="  "), draft(client_id=999), draft(due_date="2026-02-31"), draft(status="unknown"), draft(notes="a" * 1501), {**draft(), "role": "admin"}]:
            assert client.post("/api/tasks", json=invalid).status_code == 422
        assert len(client.get("/api/register").json()["tasks"]) == 8


def test_concurrent_admin_changes_cannot_silently_overwrite(portal):
    app, _ = portal
    with TestClient(app) as one, TestClient(app) as two:
        sign_in(one); sign_in(two)
        task = one.get("/api/register").json()["tasks"][0]
        path = f'/api/tasks/{task["id"]}'
        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(client.patch, path, json={**editable(task), "notes": note}) for client, note in [(one, "First change"), (two, "Second change")]]
            responses = [f.result() for f in futures]
        assert sorted(r.status_code for r in responses) == [200, 409]
        winner = next(r.json() for r in responses if r.status_code == 200)
        saved = next(t for t in one.get("/api/register").json()["tasks"] if t["id"] == task["id"])
        assert saved["notes"] == winner["notes"] and saved["version"] == 2


def test_expired_session_and_unknown_task(portal):
    app, path = portal
    with TestClient(app) as client:
        sign_in(client)
        assert client.patch("/api/tasks/99999", json={**draft(), "version": 1}).status_code == 404
        with sqlite3.connect(path) as db:
            db.execute("UPDATE sessions SET expires_at=0")
        assert client.get("/api/register").status_code == 401
        assert client.post("/api/tasks", json=draft()).status_code == 401
        assert client.get("/api/session").json()["user"] is None


def test_reset_command_restores_seed_and_invalidates_sessions(portal):
    app, path = portal
    with TestClient(app) as client:
        sign_in(client)
        client.post("/api/tasks", json=draft())
        import sys
        run = subprocess.run([sys.executable, str(ROOT / "app.py"), "reset", "--yes"], env={**os.environ, "DB_PATH": str(path)}, capture_output=True, text=True, check=False)
        assert run.returncode == 0, run.stderr
        assert client.get("/api/register").status_code == 401
        sign_in(client, "viewer")
        assert len(client.get("/api/register").json()["tasks"]) == 8


def test_login_attempts_are_bounded(portal):
    app, _ = portal
    with TestClient(app) as client:
        token = client.get("/api/session").json()["csrf"]
        for _ in range(20):
            assert client.post("/api/login", json={"username": "viewer", "password": "wrong"}, headers={"X-CSRF-Token": token}).status_code == 401
        assert client.post("/api/login", json={"username": "viewer", "password": "wrong"}, headers={"X-CSRF-Token": token}).status_code == 429
