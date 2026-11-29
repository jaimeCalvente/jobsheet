from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import create_app

PREFIX = "/api/quoting"
SAMPLE = Path(__file__).parents[1] / "public" / "supplier-prices.csv"


@pytest.fixture
def portal(tmp_path):
    path = tmp_path / "quoting.db"
    return create_app(path, support_enabled=True), path


def sign_in(client, username="admin", password="edit-demo-2026"):
    session = client.get("/api/session").json()
    response = client.post("/api/login", json={"username": username, "password": password},
                           headers={"X-CSRF-Token": session["csrf"]})
    assert response.status_code == 200
    client.headers.update({"X-CSRF-Token": response.json()["csrf"]})


def prices(client):
    return {item["sku"]: item for item in client.get(PREFIX).json()["catalog"]}


def draft(**changes):
    return {
        "customer": "Granby Court Hotel", "job": "Pump replacement", "notes": "Scope of work",
        "discount": 0,
        "lines": [{"sku": "PMP-075", "quarters": 4, "price": 12000},
                  {"sku": "LABOUR", "quarters": 10, "price": 6500}],
        **changes,
    }


def upload(client):
    response = client.post(PREFIX + "/imports", json={"filename": "sample.csv", "text": SAMPLE.read_text()})
    assert response.status_code == 201
    return response.json()


def issue_body(client, quote, **changes):
    values = {**quote["draft"], **changes}
    catalog = prices(client)
    return {**values, "version": quote["version"],
            "book_versions": {line["sku"]: catalog[line["sku"]]["version"] for line in values["lines"]}}


def test_import_requires_review_is_transactional_and_persists(portal):
    app, path = portal
    with TestClient(app) as client:
        sign_in(client)
        record = upload(client)
        assert [row["status"] for row in record["rows"]] == ["matched"] * 4 + ["duplicate", "unmatched"]
        url = PREFIX + f"/imports/{record['id']}/apply"
        assert client.post(url, json={"resolutions": []}).status_code == 422
        invalid = {"resolutions": [{"row": 6, "sku": None}, {"row": 7, "sku": "PMP-075"}]}
        assert client.post(url, json=invalid).status_code == 422
        assert prices(client)["PMP-075"]["cost"] == 8000
        valid = {"resolutions": [{"row": 6, "sku": None}, {"row": 7, "sku": "CON-200"}]}
        applied = client.post(url, json=valid)
        assert applied.status_code == 200
        assert applied.json()["rows"][-1]["previous_cost"] == 1050
        assert client.post(url, json=valid).json() == applied.json()
        assert prices(client)["PMP-075"]["price"] == 12000
        assert client.patch(PREFIX + "/catalog/PMP-075", json={"version": 2, "price": 12000}).status_code == 422
        assert client.patch(PREFIX + "/catalog/PMP-075", json={"version": 2, "price": 13143}).status_code == 200

    with TestClient(create_app(path, support_enabled=True)) as restarted:
        sign_in(restarted)
        assert restarted.get(PREFIX).json()["imports"][0] == applied.json()
        assert prices(restarted)["CON-200"]["cost"] == 1200
        assert prices(restarted)["PMP-075"]["price"] == 13143


def test_issue_validates_margin_and_preserves_customer_snapshot(portal):
    app, path = portal
    with TestClient(app) as client:
        sign_in(client)
        response = client.post(PREFIX + "/quotes", json=draft())
        assert response.status_code == 201
        quote = response.json()
        url = PREFIX + f"/quotes/{quote['quote_id']}/1"
        assert client.get(url + "/customer").status_code == 409
        bad = issue_body(client, quote, discount=15)
        assert client.post(url + "/issue", json=bad).status_code == 422
        good = issue_body(client, quote, notes="=2+2")
        assert client.patch(PREFIX + "/catalog/PMP-075", json={"version": 1, "price": 13143}).status_code == 200
        assert client.post(url + "/issue", json=good).status_code == 409
        good = issue_body(client, quote, notes="=2+2")
        issued = client.post(url + "/issue", json=good)
        assert issued.status_code == 200
        assert client.post(url + "/issue", json=good).json() == issued.json()
        assert issued.json()["totals"]["cost"] == 15000
        customer = client.get(url + "/customer").json()
        assert customer["total"] == 33900
        assert "cost" not in customer and "margin" not in customer and "profit" not in customer
        assert "unit_cost" not in customer["lines"][0]
        export = client.get(url + "/customer.csv")
        assert export.headers["content-disposition"].endswith('-r1.csv"')
        assert "339.00" in export.text and "'=2+2" in export.text
        assert "cost" not in export.text and "margin" not in export.text
        assert client.patch(url, json={**draft(), "version": 2}).status_code == 409

        revised = client.post(url + "/revise", json={}).json()
        assert revised["revision"] == 2
        assert client.post(url + "/revise", json={}).json() == revised
        next_url = url[:-1] + "2"
        changes = {**draft(job="Pump replacement and testing"), "version": 1}
        assert client.patch(next_url, json=changes).status_code == 200
        assert client.patch(next_url, json=changes).status_code == 409

    with TestClient(create_app(path, support_enabled=True)) as restarted:
        sign_in(restarted)
        assert restarted.get(url + "/customer").json() == customer
        revisions = restarted.get(PREFIX).json()["revisions"]
        assert revisions[0]["draft"]["job"] == "Pump replacement and testing"
        assert revisions[1]["issued_at"]


def test_quoting_staff_permissions(portal):
    app, _ = portal
    with TestClient(app) as client:
        assert client.get(PREFIX).status_code == 401
        sign_in(client, "viewer", "view-demo-2026")
        assert client.get(PREFIX).status_code == 200
        assert client.post(PREFIX + "/quotes", json=draft()).status_code == 403
        assert client.post(PREFIX + "/imports", json={"filename": "sample.csv", "text": SAMPLE.read_text()}).status_code == 403
    with TestClient(app) as client:
        sign_in(client, "dunmore", "client-demo-2026")
        assert client.get(PREFIX).status_code == 403
