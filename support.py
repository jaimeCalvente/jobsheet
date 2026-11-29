"""Tenant-scoped support tickets, append-only conversation, and incident evidence."""
import secrets
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

Kind = Literal["incident", "service_request", "change_request"]
Status = Literal["open", "in_progress", "waiting", "resolved"]
Priority = Literal["normal", "high", "urgent"]
Owner = Literal["Janet", "Darren", "Asif", ""]
TRANSITIONS = {
    "open": ("in_progress", "waiting", "resolved"),
    "in_progress": ("waiting", "resolved"),
    "waiting": ("in_progress", "resolved"),
    "resolved": ("open",),
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS client_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    client_id INTEGER NOT NULL REFERENCES clients(id));
CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id),
    kind TEXT NOT NULL, title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal',
    owner TEXT NOT NULL DEFAULT '', resolution TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ticket_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('message','note','status','assignment','resolution')),
    author TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS incident_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    source TEXT NOT NULL, observed_at TEXT NOT NULL, fact TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tickets_by_client ON tickets(client_id, updated_at);
CREATE INDEX IF NOT EXISTS entries_by_ticket ON ticket_entries(ticket_id, id);
CREATE INDEX IF NOT EXISTS evidence_by_ticket ON incident_events(ticket_id, observed_at);
"""


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class CreateTicket(Input):
    client_id: int | None = Field(default=None, ge=1)
    kind: Kind
    title: str = Field(min_length=3, max_length=120)
    body: str = Field(min_length=3, max_length=2000)


class Reply(Input):
    body: str = Field(min_length=3, max_length=2000)
    visibility: Literal["public", "internal"] = "public"


class Version(Input):
    version: int = Field(ge=1)


class UpdateTicket(Version):
    status: Status
    priority: Priority
    owner: Owner
    resolution: str = Field(default="", max_length=2000)


class TicketQuestion(Input):
    question: str = Field(min_length=3, max_length=600)


def utc_now():
    return datetime.now(UTC).isoformat(timespec="seconds")


def entry(db, ticket_id, kind, author, body, at=None):
    db.execute(
        "INSERT INTO ticket_entries(ticket_id,kind,author,body,created_at) VALUES (?,?,?,?,?)",
        (ticket_id, kind, author, body, at or utc_now()),
    )


def seed_accounts(db, password_hash):
    for username, client_id in [("dunmore", 1), ("bhatti", 2)]:
        account = db.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
        if not account:
            salt = secrets.token_hex(16)
            user_id = db.execute(
                "INSERT INTO users(username,salt,password_hash,role) VALUES (?,?,?,'viewer')",
                (username, salt, password_hash("client-demo-2026", salt)),
            ).lastrowid
            db.execute("INSERT INTO client_accounts VALUES (?,?)", (user_id, client_id))
        elif not db.execute(
            "SELECT 1 FROM client_accounts WHERE user_id=? AND client_id=?", (account["id"], client_id)
        ).fetchone():
            raise RuntimeError(f"Reserved client account {username} has conflicting membership.")


def seed_tickets(db):
    if db.execute("SELECT 1 FROM tickets LIMIT 1").fetchone():
        return
    base = (datetime.now(UTC) - timedelta(days=1)).replace(hour=9, minute=14, second=0, microsecond=0)
    at = base.isoformat()
    samples = [
        (1, "incident", "Contact form confirmations, but no emails", "in_progress", "high", "Asif",
         "The booking enquiry form shows the confirmation screen. Two test enquiries did not reach our reservations inbox."),
        (1, "service_request", "Update Friday reception hours", "open", "normal", "",
         "Can you update the contact page to show Friday reception hours as 09:00–17:00 from next week?"),
        (1, "change_request", "Third round of homepage revisions", "waiting", "normal", "Janet",
         "Could we try one more homepage layout after the two review rounds we have completed?"),
        (2, "change_request", "Confirm our third homepage review round", "open", "normal", "Darren",
         "Can you confirm whether the third round of homepage revisions is included before we send feedback?"),
    ]
    for client_id, kind, title, status, priority, owner, body in samples:
        ticket_id = db.execute(
            "INSERT INTO tickets(client_id,kind,title,status,priority,owner,updated_at) VALUES (?,?,?,?,?,?,?)",
            (client_id, kind, title, status, priority, owner, at),
        ).lastrowid
        author = "dunmore" if client_id == 1 else "bhatti"
        entry(db, ticket_id, "message", author, body, at)
        if status != "open":
            entry(db, ticket_id, "status", f"Studio · {owner}", f"open → {status}", at)
        if kind == "incident":
            entry(db, ticket_id, "message", "Studio · Asif",
                  "Thanks for reporting this. We’ll check how the form hands enquiries to the mail provider.", at)
            entry(db, ticket_id, "note", "Studio · Asif",
                  "Compare submission JB-1042 with provider logs before proposing a fix.", at)
            events = [
                ("form_accepted", "Contact form", "Submission JB-1042 recorded as accepted."),
                ("smtp_auth_failed", "Mail relay", "Delivery attempt for JB-1042 rejected with SMTP 535 authentication unsuccessful."),
                ("delivery_deferred", "Delivery worker", "JB-1042 marked undelivered. No successful delivery was recorded for this attempt."),
            ]
            db.executemany(
                "INSERT INTO incident_events(ticket_id,code,source,observed_at,fact) VALUES (?,?,?,?,?)",
                [(ticket_id, code, source, (base + timedelta(seconds=i)).isoformat(), fact)
                 for i, (code, source, fact) in enumerate(events)],
            )


def triage(events):
    codes = {event["code"] for event in events}
    if "smtp_auth_failed" in codes:
        causes = [
            "The relay credentials may be expired, revoked or configured for a different sender.",
            "The provider may require a different authentication method or block this account from SMTP access.",
        ]
        next_check = (
            "Have the mail provider owner compare the failed attempt timestamp with provider authentication logs "
            "and confirm the approved sender identity and authentication method. Retest with a synthetic enquiry "
            "after a verified fix, then confirm receipt."
        )
    else:
        causes = []
        next_check = "Collect the submission timestamp and correlate it with transport and delivery records."
    return {"observed": events, "possible_causes": causes, "next_check": next_check}


def attach_support(app, database, signed_in, staff, admin, ask_scope):
    def load(db, ticket_id, user):
        row = db.execute(
            """SELECT t.*, c.name AS client FROM tickets t JOIN clients c ON c.id=t.client_id
               WHERE t.id=? AND (? IS NULL OR t.client_id=?)""",
            (ticket_id, user["client_id"], user["client_id"]),
        ).fetchone()
        if not row:
            raise HTTPException(404, "Ticket not found.")
        return row

    def summary(row, user):
        ticket = {key: row[key] for key in (
            "id", "client_id", "client", "kind", "title", "status", "updated_at"
        )}
        if user["client_id"] is None:
            ticket.update(owner=row["owner"], priority=row["priority"])
        return ticket

    def detail(db, row, user):
        ticket = {**summary(row, user), "version": row["version"], "resolution": row["resolution"]}
        ticket["entries"] = [dict(e) for e in db.execute(
            """SELECT id,kind,author,body,created_at FROM ticket_entries
               WHERE ticket_id=? AND (? IS NULL OR kind IN ('message','status','resolution')) ORDER BY id""",
            (row["id"], user["client_id"]),
        )]
        if user["client_id"] is None:
            ticket["status_options"] = TRANSITIONS[row["status"]]
        return ticket

    def fetch_detail(db, ticket_id, user):
        return detail(db, load(db, ticket_id, user), user)

    def current_version(row, version):
        if row["version"] != version:
            raise HTTPException(409, "This ticket changed. Refresh it before saving.")

    @app.get("/api/tickets")
    def queue(user=Depends(signed_in)):
        with database() as db:
            db.execute("BEGIN")
            clients = [dict(c) for c in db.execute(
                "SELECT id,name FROM clients WHERE ? IS NULL OR id=? ORDER BY id",
                (user["client_id"], user["client_id"]),
            )]
            rows = db.execute(
                """SELECT t.*, c.name AS client FROM tickets t JOIN clients c ON c.id=t.client_id
                   WHERE ? IS NULL OR t.client_id=?
                   ORDER BY t.status='resolved', t.updated_at DESC, t.id ASC""",
                (user["client_id"], user["client_id"]),
            )
            return {"clients": clients, "tickets": [summary(row, user) for row in rows]}

    @app.post("/api/tickets", status_code=201)
    def create_ticket(body: CreateTicket, user=Depends(signed_in)):
        client_id = user["client_id"]
        if client_id is not None and body.client_id not in (None, client_id):
            raise HTTPException(403, "Choose your own client account.")
        if client_id is None:
            admin(user)
            client_id = body.client_id
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM clients WHERE id=?", (client_id,)).fetchone():
                raise HTTPException(422, "Choose a client.")
            if db.execute("SELECT COUNT(*) FROM tickets").fetchone()[0] >= 500:
                raise HTTPException(409, "This local demo holds up to 500 tickets.")
            ticket_id = db.execute(
                "INSERT INTO tickets(client_id,kind,title,updated_at) VALUES (?,?,?,?)",
                (client_id, body.kind, body.title, utc_now()),
            ).lastrowid
            entry(db, ticket_id, "message", user["username"], body.body)
            result = fetch_detail(db, ticket_id, user)
            db.commit()
            return result

    @app.get("/api/tickets/{ticket_id}")
    def get_ticket(ticket_id: int, user=Depends(signed_in)):
        with database() as db:
            db.execute("BEGIN")
            return fetch_detail(db, ticket_id, user)

    @app.post("/api/tickets/{ticket_id}/replies", status_code=201)
    def reply(ticket_id: int, body: Reply, user=Depends(signed_in)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            row = load(db, ticket_id, user)
            if user["client_id"] is None:
                admin(user)
            elif body.visibility != "public":
                raise HTTPException(403, "Client replies are public to the ticket participants.")
            if body.visibility == "public" and row["status"] == "resolved":
                raise HTTPException(409, "Reopen this ticket before posting a reply.")
            kind = "note" if body.visibility == "internal" else "message"
            entry(db, ticket_id, kind, user["username"], body.body)
            if kind == "message":
                db.execute("UPDATE tickets SET version=version+1,updated_at=? WHERE id=?", (utc_now(), ticket_id))
            result = fetch_detail(db, ticket_id, user)
            db.commit()
            return result

    @app.patch("/api/tickets/{ticket_id}")
    def update(ticket_id: int, body: UpdateTicket, user=Depends(admin)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            row = load(db, ticket_id, user)
            current_version(row, body.version)
            changed_status = body.status != row["status"]
            if changed_status and body.status not in TRANSITIONS[row["status"]]:
                raise HTTPException(409, "This status change is not allowed.")
            if body.status == "resolved" and not body.resolution:
                raise HTTPException(422, "Record a customer-visible resolution before resolving.")
            if body.status != "resolved" and body.resolution:
                raise HTTPException(422, "A resolution is only recorded when the ticket is resolved.")
            result = update_ticket(db, row, user, body.status, body.priority, body.owner, body.resolution)
            db.commit()
            return result

    def update_ticket(db, row, user, status, priority, owner, resolution):
        ticket_id = row["id"]
        changed_status = status != row["status"]
        changed_resolution = resolution != row["resolution"]
        changed_assignment = (priority, owner) != (row["priority"], row["owner"])
        if changed_status or changed_resolution or changed_assignment:
            now = utc_now()
            db.execute(
                """UPDATE tickets SET status=?,priority=?,owner=?,resolution=?,version=version+1,updated_at=?
                   WHERE id=?""",
                (status, priority, owner, resolution, now if changed_status or changed_resolution else row["updated_at"], ticket_id),
            )
            if changed_status:
                entry(db, ticket_id, "status", user["username"], f"{row['status']} → {status}", now)
            if changed_resolution and resolution:
                entry(db, ticket_id, "resolution", user["username"], resolution, now)
            if changed_assignment:
                entry(db, ticket_id, "assignment", user["username"],
                      f"{row['priority']} / {row['owner'] or 'Unassigned'} → {priority} / {owner or 'Unassigned'}", now)
        return fetch_detail(db, ticket_id, user)

    @app.post("/api/tickets/{ticket_id}/reopen")
    def reopen(ticket_id: int, body: Version, user=Depends(signed_in)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            row = load(db, ticket_id, user)
            if user["client_id"] is None:
                admin(user)
            current_version(row, body.version)
            if row["status"] != "resolved":
                raise HTTPException(409, "Only resolved tickets can be reopened.")
            result = update_ticket(db, row, user, "open", row["priority"], row["owner"], "")
            db.commit()
            return result

    @app.get("/api/tickets/{ticket_id}/evidence")
    def evidence(ticket_id: int, user=Depends(staff)):
        with database() as db:
            db.execute("BEGIN")
            row = load(db, ticket_id, user)
            if row["kind"] != "incident":
                raise HTTPException(404, "Incident evidence is available for incidents.")
            events = [dict(event) for event in db.execute(
                """SELECT id,code,source,observed_at,fact FROM incident_events
                   WHERE ticket_id=? ORDER BY observed_at,id""",
                (ticket_id,),
            )]
            return triage(events)

    @app.post("/api/tickets/{ticket_id}/answers")
    def answers(ticket_id: int, body: TicketQuestion, user=Depends(staff)):
        with database() as db:
            row = load(db, ticket_id, user)
        return ask_scope(row["client_id"], body.question, user)
