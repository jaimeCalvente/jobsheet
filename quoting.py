"""Persistent quotation register and supplier price book."""
import csv
import io
import json
import re
from datetime import UTC, datetime, timedelta

from fastapi import Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, StrictInt

SCHEMA = """
CREATE TABLE IF NOT EXISTS quoting_catalog (
    sku TEXT PRIMARY KEY, name TEXT NOT NULL, unit TEXT NOT NULL,
    cost INTEGER NOT NULL, price INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS quoting_imports (
    id INTEGER PRIMARY KEY, filename TEXT NOT NULL, created_at TEXT NOT NULL,
    created_by TEXT NOT NULL, applied_at TEXT, rows TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS quoting_quotes (
    id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS quoting_revisions (
    quote_id INTEGER NOT NULL REFERENCES quoting_quotes(id), revision INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, draft TEXT NOT NULL, issued TEXT, issued_at TEXT,
    created_by TEXT NOT NULL, PRIMARY KEY(quote_id, revision));
"""
CATALOG = (
    ("PMP-075", "Circulation pump · 0.75 kW", "each", 8000, 12000),
    ("FLT-420", "Cartridge filter · 420 mm", "each", 14500, 21000),
    ("SEAL-32", "Mechanical seal kit · 32 mm", "each", 1800, 3000),
    ("VAL-050", "Isolation valve · 50 mm", "each", 2400, 3500),
    ("CON-200", "Flexible connector · 200 mm", "each", 1050, 1900),
    ("LABOUR", "Installation & commissioning", "hour", 2800, 6500),
)
MINIMUM_MARGIN = 25
TARGET_MARGIN = 30
VAT = 20


def seed_quoting(db):
    db.executemany(
        "INSERT OR IGNORE INTO quoting_catalog(sku,name,unit,cost,price) VALUES (?,?,?,?,?)", CATALOG
    )


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SupplierFile(Input):
    filename: str = Field(min_length=1, max_length=160)
    text: str = Field(min_length=1, max_length=100_000)


class Resolution(Input):
    row: StrictInt = Field(ge=2)
    sku: str | None = Field(default=None, min_length=1, max_length=32)


class ApplyImport(Input):
    resolutions: list[Resolution] = Field(max_length=200)


class BookPrice(Input):
    version: StrictInt = Field(ge=1)
    price: StrictInt = Field(ge=1, le=10_000_000)


class Line(Input):
    sku: str = Field(min_length=1, max_length=32)
    quarters: StrictInt = Field(ge=1, le=3996)
    price: StrictInt = Field(ge=1, le=10_000_000)


class Draft(Input):
    customer: str = Field(default="", max_length=100)
    job: str = Field(default="", max_length=160)
    notes: str = Field(default="", max_length=1000)
    discount: StrictInt = Field(default=0, ge=0, le=40)
    lines: list[Line] = Field(max_length=50)


class SaveDraft(Draft):
    version: StrictInt = Field(ge=1)


class IssueDraft(SaveDraft):
    book_versions: dict[str, StrictInt] = Field(max_length=50)


def timestamp():
    return datetime.now(UTC).isoformat()


def money_round(numerator, denominator):
    return (numerator * 2 + denominator) // (2 * denominator)


def quote_totals(draft, products):
    lines = []
    for line in draft["lines"]:
        product = products.get(line["sku"])
        if product is None:
            raise HTTPException(422, f"Unknown price book item: {line['sku']}.")
        if product["unit"] == "each" and line["quarters"] % 4:
            raise HTTPException(422, f"{product['name']} requires a whole quantity.")
        gross = money_round(line["quarters"] * line["price"], 4)
        cost = money_round(line["quarters"] * product["cost"], 4)
        net = money_round(gross * (100 - draft["discount"]), 100)
        lines.append({
            **line, "name": product["name"], "unit": product["unit"],
            "unit_cost": product["cost"], "cost": cost, "gross": gross, "net": net,
            "margin": (net - cost) / net * 100 if net else 0,
            "below_floor": not net or (net - cost) * 100 < net * MINIMUM_MARGIN,
        })
    subtotal = sum(line["gross"] for line in lines)
    net = sum(line["net"] for line in lines)
    cost = sum(line["cost"] for line in lines)
    vat = money_round(net * VAT, 100)
    return {
        "lines": lines, "subtotal": subtotal, "discount_amount": subtotal - net, "net": net,
        "cost": cost, "profit": net - cost, "vat": vat, "total": net + vat,
        "vat_rate": VAT,
        "margin": (net - cost) / net * 100 if net else 0,
    }


def price_book(db):
    return {row["sku"]: dict(row) for row in db.execute("SELECT * FROM quoting_catalog ORDER BY rowid")}


def parse_supplier(text, products):
    if len(text.encode()) > 100_000:
        raise HTTPException(413, "Choose a CSV of up to 100 KB.")
    reader = csv.reader(io.StringIO(text.lstrip("\ufeff"), newline=""), strict=True)
    try:
        header = next(reader, [])
        if [column.strip().lower() for column in header] != ["sku", "description", "cost"]:
            raise HTTPException(422, "Use the columns sku,description,cost.")
        seen = set()
        rows = []
        for values in reader:
            if not any(value.strip() for value in values):
                continue
            if len(rows) >= 200:
                raise HTTPException(422, "A file can contain up to 200 products.")
            sku, description, amount = (values + ["", "", ""])[:3]
            sku, description, amount = sku.strip().upper(), description.strip(), amount.strip()
            cost = None
            if re.fullmatch(r"[0-9]{1,6}(\.[0-9]{1,2})?", amount):
                pounds, _, pence = amount.partition(".")
                cost = int(pounds) * 100 + int(pence.ljust(2, "0"))
            product = products.get(sku)
            if len(values) != 3 or not (0 < len(sku) <= 32 and 0 < len(description) <= 160) or not cost or cost > 10_000_000:
                status = "invalid"
            elif sku in seen:
                status = "duplicate"
            elif product is None or product["unit"] != "each":
                status = "unmatched"
            else:
                status = "matched"
            if status in ("matched", "unmatched"):
                seen.add(sku)
            rows.append({
                "row": reader.line_num, "sku": sku[:32], "description": description[:160],
                "cost": cost, "status": status,
                "previous_cost": product["cost"] if status == "matched" else None,
            })
    except csv.Error as error:
        raise HTTPException(422, "The CSV contains a malformed quoted field.") from error
    if not rows:
        raise HTTPException(422, "The CSV contains no product rows.")
    return rows


def read_import(row):
    return {**dict(row), "rows": json.loads(row["rows"])}


def read_revision(db, quote_id, revision):
    row = db.execute(
        """SELECT r.*, q.created_at FROM quoting_revisions r
           JOIN quoting_quotes q ON q.id=r.quote_id WHERE r.quote_id=? AND r.revision=?""",
        (quote_id, revision),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Quote revision not found.")
    return row


def reference(row):
    return f"Q-{row['created_at'][:4]}-{row['quote_id']:03}"


def revision_payload(row):
    return {
        "quote_id": row["quote_id"], "reference": reference(row), "revision": row["revision"],
        "version": row["version"], "issued_at": row["issued_at"], "created_by": row["created_by"],
        "draft": json.loads(row["draft"]), "totals": json.loads(row["issued"]) if row["issued"] else None,
    }


def ensure_draft(row, version):
    if row["issued_at"] or row["version"] != version:
        raise HTTPException(409, "This draft has changed. Reopen it to get the latest revision.")


def customer_quote(row):
    if not row["issued"]:
        raise HTTPException(409, "Issue this revision before exporting it.")
    draft = json.loads(row["draft"])
    totals = json.loads(row["issued"])
    return {
        **{key: draft[key] for key in ("customer", "job", "notes", "discount")},
        **{key: totals[key] for key in ("subtotal", "discount_amount", "net", "vat", "total")},
        "lines": [{key: line[key] for key in ("name", "sku", "unit", "quarters", "price", "gross")}
                  for line in totals["lines"]],
        "reference": reference(row), "revision": row["revision"], "issued_at": row["issued_at"],
        "valid_until": (datetime.fromisoformat(row["issued_at"]).date() + timedelta(days=14)).isoformat(),
        "vat_rate": totals.get("vat_rate", VAT),
    }


def csv_text(value):
    return "'" + value if value.lstrip().startswith(("=", "+", "-", "@")) else value


def attach_quoting(app, database, staff, admin):
    prefix = "/api/quoting"

    @app.get(prefix + "/example")
    def example():
        # The public paper preview always uses the fictional starter price book.
        return [{"sku": sku, "name": name, "unit": unit, "cost": cost, "price": price, "version": 1}
                for sku, name, unit, cost, price in CATALOG]

    @app.get(prefix)
    def workspace(_user=Depends(staff)):
        with database() as db:
            db.execute("BEGIN")
            catalog = list(price_book(db).values())
            revisions = [revision_payload(row) for row in db.execute(
                """SELECT r.*, q.created_at FROM quoting_revisions r JOIN quoting_quotes q ON q.id=r.quote_id
                   ORDER BY q.id DESC, r.revision DESC"""
            )]
            imports = [read_import(row) for row in db.execute("SELECT * FROM quoting_imports ORDER BY id DESC LIMIT 20")]
        return {"catalog": catalog, "revisions": revisions, "imports": imports}

    @app.post(prefix + "/imports", status_code=201)
    def upload(body: SupplierFile, user=Depends(admin)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            rows = parse_supplier(body.text, price_book(db))
            import_id = db.execute(
                "INSERT INTO quoting_imports(filename,created_at,created_by,rows) VALUES (?,?,?,?)",
                (body.filename, timestamp(), user["username"], json.dumps(rows)),
            ).lastrowid
            result = read_import(db.execute("SELECT * FROM quoting_imports WHERE id=?", (import_id,)).fetchone())
            db.commit()
        return result

    @app.post(prefix + "/imports/{import_id}/apply")
    def apply_import(import_id: int, body: ApplyImport, _user=Depends(admin)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            saved = db.execute("SELECT * FROM quoting_imports WHERE id=?", (import_id,)).fetchone()
            if saved is None:
                raise HTTPException(404, "Supplier import not found.")
            if saved["applied_at"]:
                return read_import(saved)
            rows = json.loads(saved["rows"])
            resolutions = {item.row: item.sku for item in body.resolutions}
            exceptions = {row["row"] for row in rows if row["status"] != "matched"}
            if resolutions.keys() != exceptions or len(resolutions) != len(body.resolutions):
                raise HTTPException(422, "Review each exception before applying costs.")
            products = price_book(db)
            used = set()
            for row in rows:
                sku = row["sku"] if row["status"] == "matched" else resolutions[row["row"]]
                if sku is None:
                    row["resolved_sku"] = None
                    continue
                product = products.get(sku)
                if (row["status"] not in ("matched", "unmatched") or product is None or
                        product["unit"] != "each" or sku in used):
                    raise HTTPException(422, f"Row {row['row']} must map to an unused part or be excluded.")
                if row["status"] == "matched" and product["cost"] != row["previous_cost"]:
                    raise HTTPException(409, "A matched cost has changed. Upload the CSV again to review the current prices.")
                used.add(sku)
                row.update(resolved_sku=sku, previous_cost=product["cost"])
                db.execute("UPDATE quoting_catalog SET cost=?,version=version+1 WHERE sku=? AND cost<>?",
                           (row["cost"], sku, row["cost"]))
            applied = timestamp()
            db.execute("UPDATE quoting_imports SET applied_at=?,rows=? WHERE id=?", (applied, json.dumps(rows), import_id))
            db.commit()
            return {**dict(saved), "applied_at": applied, "rows": rows}

    @app.patch(prefix + "/catalog/{sku}")
    def set_price(sku: str, body: BookPrice, _user=Depends(admin)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            product = price_book(db).get(sku)
            if product is None:
                raise HTTPException(404, "Price book item not found.")
            if body.version != product["version"]:
                raise HTTPException(409, "The price book has changed. Refresh to review the current prices.")
            if (body.price - product["cost"]) * 100 < body.price * MINIMUM_MARGIN:
                raise HTTPException(422, "The selling price must meet the 25% minimum margin.")
            db.execute("UPDATE quoting_catalog SET price=?,version=version+1 WHERE sku=?", (body.price, sku))
            db.commit()
        return {"ok": True}

    @app.post(prefix + "/quotes", status_code=201)
    def create_draft(body: Draft, user=Depends(admin)):
        values = body.model_dump()
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            quote_totals(values, price_book(db))
            quote_id = db.execute("INSERT INTO quoting_quotes(created_at) VALUES (?)", (timestamp(),)).lastrowid
            db.execute(
                "INSERT INTO quoting_revisions(quote_id,revision,draft,created_by) VALUES (?,1,?,?)",
                (quote_id, json.dumps(values), user["username"]),
            )
            result = revision_payload(read_revision(db, quote_id, 1))
            db.commit()
        return result

    @app.patch(prefix + "/quotes/{quote_id}/{revision}")
    def save_draft(quote_id: int, revision: int, body: SaveDraft, _user=Depends(admin)):
        values = body.model_dump(exclude={"version"})
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            ensure_draft(read_revision(db, quote_id, revision), body.version)
            quote_totals(values, price_book(db))
            db.execute(
                "UPDATE quoting_revisions SET version=version+1,draft=? WHERE quote_id=? AND revision=?",
                (json.dumps(values), quote_id, revision),
            )
            result = revision_payload(read_revision(db, quote_id, revision))
            db.commit()
        return result

    @app.post(prefix + "/quotes/{quote_id}/{revision}/issue")
    def issue(quote_id: int, revision: int, body: IssueDraft, _user=Depends(admin)):
        values = body.model_dump(exclude={"version", "book_versions"})
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            row = read_revision(db, quote_id, revision)
            if row["issued_at"] and row["version"] == body.version + 1 and json.loads(row["draft"]) == values:
                return revision_payload(row)
            ensure_draft(row, body.version)
            if not values["customer"] or not values["job"] or not values["lines"]:
                raise HTTPException(422, "Enter a customer, job description and at least one line.")
            products = price_book(db)
            totals = quote_totals(values, products)
            if {line["sku"]: products[line["sku"]]["version"] for line in values["lines"]} != body.book_versions:
                raise HTTPException(409, "The price book changed. Refresh it and review this draft before issuing.")
            below = [line["name"] for line in totals["lines"] if line["below_floor"]]
            if below:
                raise HTTPException(422, "Below the 25% minimum after discount: " + ", ".join(below) + ".")
            db.execute(
                "UPDATE quoting_revisions SET version=version+1,draft=?,issued=?,issued_at=? WHERE quote_id=? AND revision=?",
                (json.dumps(values), json.dumps(totals), timestamp(), quote_id, revision),
            )
            result = revision_payload(read_revision(db, quote_id, revision))
            db.commit()
        return result

    @app.post(prefix + "/quotes/{quote_id}/{revision}/revise", status_code=201)
    def revise(quote_id: int, revision: int, user=Depends(admin)):
        with database() as db:
            db.execute("BEGIN IMMEDIATE")
            row = read_revision(db, quote_id, revision)
            if not row["issued_at"]:
                raise HTTPException(409, "Issue this draft before creating another revision.")
            latest = db.execute(
                "SELECT MAX(revision) FROM quoting_revisions WHERE quote_id=?", (quote_id,)
            ).fetchone()[0]
            if latest == revision:
                latest += 1
                db.execute(
                    "INSERT INTO quoting_revisions(quote_id,revision,draft,created_by) VALUES (?,?,?,?)",
                    (quote_id, latest, row["draft"], user["username"]),
                )
            result = revision_payload(read_revision(db, quote_id, latest))
            db.commit()
        return result

    @app.get(prefix + "/quotes/{quote_id}/{revision}/customer")
    def customer(quote_id: int, revision: int, _user=Depends(staff)):
        with database() as db:
            return customer_quote(read_revision(db, quote_id, revision))

    @app.get(prefix + "/quotes/{quote_id}/{revision}/customer.csv")
    def export_csv(quote_id: int, revision: int, _user=Depends(staff)):
        with database() as db:
            quote = customer_quote(read_revision(db, quote_id, revision))
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerows([
            ["Quotation", quote["reference"]], ["Revision", quote["revision"]],
            ["Customer", csv_text(quote["customer"])], ["Job", csv_text(quote["job"])],
            ["Valid until", quote["valid_until"]], [],
            ["SKU", "Description", "Quantity", "Unit", "Unit price (GBP)", "Amount (GBP)"],
        ])
        decimal = lambda pence: f"{pence / 100:.2f}"
        for line in quote["lines"]:
            writer.writerow([line["sku"], line["name"], f"{line['quarters'] / 4:g}", line["unit"],
                             decimal(line["price"]), decimal(line["gross"])])
        for name, amount in [("Subtotal", quote["subtotal"]), ("Discount", quote["discount_amount"]),
                             (f"VAT ({quote['vat_rate']}%)", quote["vat"]), ("Total", quote["total"])]:
            writer.writerow([name, decimal(amount)])
        writer.writerow(["Scope", csv_text(quote["notes"])])
        filename = f"{quote['reference']}-r{revision}.csv"
        return Response(output.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
