from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

import answers_adapter
from app import COOKIE, create_app

PASSWORDS = {
    "admin": "edit-demo-2026", "viewer": "view-demo-2026",
    "dunmore": "client-demo-2026", "bhatti": "client-demo-2026",
}


def login(app, username, stack):
    client = stack.enter_context(TestClient(app))
    anonymous = client.get("/api/session").json()
    response = client.post("/api/login", json={"username": username, "password": PASSWORDS[username]},
                           headers={"X-CSRF-Token": anonymous["csrf"]})
    assert response.status_code == 200, response.text
    client.headers["X-CSRF-Token"] = response.json()["csrf"]
    return client


@pytest.fixture
def desk(tmp_path):
    path = tmp_path / "support.db"
    return create_app(path, support_enabled=True), path


def ticket_path(client, client_id=1, kind="incident"):
    ticket = next(t for t in client.get("/api/tickets").json()["tickets"]
                  if t["client_id"] == client_id and t["kind"] == kind)
    return f"/api/tickets/{ticket['id']}"


def draft(**changes):
    return {"kind": "service_request", "title": "Change Sunday hours",
            "body": "Please close reception at four.", **changes}


def edit(ticket, **changes):
    return {"version": ticket["version"], "status": ticket["status"], "priority": ticket["priority"],
            "owner": ticket["owner"], "resolution": ticket["resolution"], **changes}


def test_client_membership_filters_reads_and_mutations(desk):
    app, _ = desk
    with ExitStack() as stack:
        dunmore = login(app, "dunmore", stack)
        bhatti = login(app, "bhatti", stack)
        incident = ticket_path(dunmore)
        ordinary = ticket_path(bhatti, 2, "change_request")
        queue = dunmore.get("/api/tickets?client_id=2&scope=all").json()
        assert [c["id"] for c in queue["clients"]] == [1]
        assert {t["client_id"] for t in queue["tickets"]} == {1}
        assert dunmore.get(ordinary).status_code == bhatti.get(incident).status_code == 404
        assert dunmore.post(ordinary + "/replies", json={"body": "Cross-tenant write."}).status_code == 404
        assert dunmore.post(ordinary + "/reopen", json={"version": 1}).status_code == 404
        assert dunmore.patch(incident, json={"version": 1, "status": "resolved", "priority": "urgent",
                                          "owner": "Janet", "resolution": "A spoofed resolution."}).status_code == 403
        assert dunmore.post("/api/tickets", json=draft(client_id=2)).status_code == 403
        assert dunmore.post("/api/tickets", json=draft(owner="Janet")).status_code == 422
        created = dunmore.post("/api/tickets", json=draft())
        assert created.status_code == 201
        assert created.json()["client_id"] == 1
        assert created.json()["entries"][0]["body"] == draft()["body"]
        assert bhatti.get(f"/api/tickets/{created.json()['id']}").status_code == 404
        assert dunmore.get("/api/register").status_code == 403
        assert dunmore.get("/api/session").json()["user"]["role"] == "client"


def test_client_never_receives_private_note_or_assignment_audit(desk):
    app, _ = desk
    with ExitStack() as stack:
        admin = login(app, "admin", stack)
        client = login(app, "dunmore", stack)
        path = ticket_path(client)
        before = client.get(path).json()
        assert all(e["kind"] != "note" for e in before["entries"])
        assert not {"owner", "priority", "status_options"} & before.keys()
        assert client.post(path + "/replies", json={"body": "A private note.", "visibility": "internal"}).status_code == 403
        created = admin.post(path + "/replies", json={"body": "Private relay note.", "visibility": "internal"})
        assert created.status_code == 201
        assert created.json()["entries"][-1]["kind"] == "note"
        assert client.get(path).json() == before
        saved = admin.patch(path, json=edit(created.json(), owner="Janet", priority="urgent")).json()
        assert saved["entries"][-1]["kind"] == "assignment"
        after = client.get(path).json()
        assert "Private relay note." not in str(after)
        assert "assignment" not in {e["kind"] for e in after["entries"]}


def test_staff_only_evidence_and_model_derived_ticket_scope(desk, monkeypatch):
    workflow = Mock()
    workflow.invoke.return_value = {"result": {"status": "insufficient", "claims": []}}
    monkeypatch.setattr(answers_adapter, "make_workflow", lambda _: workflow)
    app, _ = desk
    with ExitStack() as stack:
        staff = login(app, "viewer", stack)
        client = login(app, "dunmore", stack)
        foreign = login(app, "bhatti", stack)
        incident = ticket_path(client)
        bhatti = ticket_path(staff, 2, "change_request")
        question = {"question": "Is round three included?"}
        for account, path in [(client, incident), (foreign, incident), (client, bhatti)]:
            assert account.get(path + "/evidence").status_code == 403
            assert account.post(path + "/answers", json=question).status_code == 403
        assert client.post("/api/answers", json={**question, "client_id": 1}).status_code == 403
        assert staff.post(bhatti + "/answers", json={**question, "client_id": 1}).status_code == 422
        assert staff.post(bhatti + "/answers?scope=1", json=question).status_code == 200
        workflow.invoke.assert_called_once_with({"scope": "2", **question})
        assert all(e["kind"] != "message" or e["body"] != question["question"] for e in staff.get(bhatti).json()["entries"])
        evidence = staff.get(incident + "/evidence").json()
        assert [row["code"] for row in evidence["observed"]] == ["form_accepted", "smtp_auth_failed", "delivery_deferred"]
        timestamps = [row["observed_at"] for row in evidence["observed"]]
        assert timestamps == sorted(set(timestamps))
        assert "535" in evidence["observed"][1]["fact"]
        assert all("may" in item for item in evidence["possible_causes"])
        assert "provider authentication logs" in evidence["next_check"]
        assert staff.get(bhatti + "/evidence").status_code == 404
        assert staff.post(incident + "/replies", json={"body": "Viewer cannot post."}).status_code == 403
        assert staff.post("/api/tickets", json=draft(client_id=1)).status_code == 403


def test_evidence_is_driven_by_stored_events(desk):
    app, _ = desk
    with ExitStack() as stack:
        admin = login(app, "admin", stack)
        created = admin.post("/api/tickets", json=draft(client_id=1, kind="incident")).json()
        evidence = admin.get(f"/api/tickets/{created['id']}/evidence").json()
        assert evidence["observed"] == evidence["possible_causes"] == []
        assert "Collect the submission timestamp" in evidence["next_check"]


def test_lifecycle_audit_stale_updates_and_persistence(desk):
    app, path = desk
    with ExitStack() as stack:
        admin = login(app, "admin", stack)
        dunmore = login(app, "dunmore", stack)
        ticket = ticket_path(dunmore, 1, "service_request")
        initial = admin.get(ticket).json()
        assert dunmore.post(ticket + "/reopen", json={"version": initial["version"]}).status_code == 409
        assert admin.patch(ticket, json=edit(initial, status="resolved", resolution="")).status_code == 422
        changed = admin.patch(ticket, json=edit(initial, status="in_progress", priority="high", owner="Darren"))
        assert changed.status_code == 200
        assert admin.patch(ticket, json=edit(initial, owner="Janet")).status_code == 409
        in_progress = changed.json()
        assert admin.patch(ticket, json=edit(in_progress, status="open")).status_code == 409
        waiting = admin.patch(ticket, json=edit(in_progress, status="waiting")).json()
        posted = dunmore.post(ticket + "/replies", json={"body": "Please start the new hours next Friday."})
        assert posted.status_code == 201
        assert admin.patch(ticket, json=edit(waiting, status="resolved", resolution="Hours published.")).status_code == 409
        latest = admin.get(ticket).json()
        resolved = admin.patch(ticket, json=edit(latest, status="resolved", resolution="Friday hours published."))
        assert resolved.status_code == 200
        assert dunmore.post(ticket + "/replies", json={"body": "Can you confirm?"}).status_code == 409
        assert dunmore.post(ticket + "/reopen", json={"version": latest["version"]}).status_code == 409
        reopened = dunmore.post(ticket + "/reopen", json={"version": resolved.json()["version"]})
        assert reopened.status_code == 200
        assert reopened.json()["resolution"] == ""
    with ExitStack() as stack:
        dunmore = login(create_app(path, support_enabled=True), "dunmore", stack)
        timeline = dunmore.get(ticket).json()["entries"]
        assert [e["body"] for e in timeline if e["kind"] == "status"] == [
            "open → in_progress", "in_progress → waiting", "waiting → resolved", "resolved → open",
        ]
        assert [e["body"] for e in timeline if e["kind"] == "resolution"] == ["Friday hours published."]


def test_concurrent_replies_append_and_concurrent_edits_conflict(desk):
    app, _ = desk
    with ExitStack() as stack:
        admin = login(app, "admin", stack)
        second = login(app, "admin", stack)
        client = login(app, "dunmore", stack)
        ticket = ticket_path(client)
        with ThreadPoolExecutor(max_workers=2) as pool:
            posts = [pool.submit(account.post, ticket + "/replies", json={"body": body})
                     for account, body in [(admin, "Studio reply."), (client, "Customer reply.")]]
            assert [response.result().status_code for response in posts] == [201, 201]
            state = admin.get(ticket).json()
            assert {e["body"] for e in state["entries"]} >= {"Studio reply.", "Customer reply."}
            edits = [pool.submit(account.patch, ticket, json=edit(state, owner=owner))
                     for account, owner in [(admin, "Janet"), (second, "Darren")]]
            assert sorted(response.result().status_code for response in edits) == [200, 409]


def test_existing_database_keeps_staff_tasks_and_v2_has_own_cookie(tmp_path):
    path = tmp_path / "existing.db"
    legacy = create_app(path, support_enabled=False)
    with ExitStack() as stack:
        old = login(legacy, "viewer", stack)
        assert old.cookies.get(COOKIE)
        tasks = old.get("/api/register").json()["tasks"]
        assert old.get("/api/tickets").status_code == 404
        support = create_app(path, support_enabled=True)
        new = login(support, "viewer", stack)
        assert not new.cookies.get(COOKIE)
        assert new.cookies.get("jobsheet_support_session")
        assert new.get("/api/register").json()["tasks"] == tasks
        assert old.get("/api/register").status_code == 200
        assert len(new.get("/api/tickets").json()["tickets"]) == 4
