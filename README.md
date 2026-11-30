# Jobsheet: quoting and cited answers for a service business

[![CI](https://github.com/jaimeCalvente/jobsheet/actions/workflows/ci.yml/badge.svg)](https://github.com/jaimeCalvente/jobsheet/actions/workflows/ci.yml)

![Revision 2 of a pump-replacement quote, with the Pricing and margin panel flagging the pump at 23.3% margin, issuing blocked and a target price offered](docs/screenshots/quoting-margin-review.png)

Small service businesses lose money in two quiet ways. A supplier raises a cost and old quotes keep going out at the old price. And staff answer "is that included?" from memory instead of from the contract.

Jobsheet is one self-hosted web app for both problems. Estimators import supplier price lists, see which lines have dropped below margin, and issue revisioned quotes that never change once sent. Staff ask questions about a client's agreement and get back sentences copied verbatim from the source document, or a plain "not in the documents". A client support desk and a task register share the same sign-in.

All companies, people and prices in the sample data are made up.

## What it does

### Quoting

An estimator uploads the supplier's price list as a `sku,description,cost` CSV (up to 200 rows or 100 KB). The review shows each row's current and new cost, the change and the quotes that use the part. An unknown SKU has to be mapped to an existing part, and a repeated SKU has to be skipped, before any cost is applied. The import is stored together with how each row was resolved.

The price book shows each part's cost, selling price and margin against a 25% minimum and a 30% target, with a one-click target price. In the sample import the pump goes from £80 to £92, its margin drops to 23.3%, and the book suggests £131.43.

Quotes are edited in a form: customer, job, a line table with quantity, unit price, cost and margin per line, scope and discount. Next to it, the Pricing and margin panel shows the gross margin and flags any line below the minimum, and the Issue quote button stays disabled with the reason underneath. The server refuses to issue a quote if any line is under the minimum after discount, or if the price book has changed since the estimator last loaded it. Issuing freezes the lines and totals. Revising an issued quote starts revision 2, and revision 1 keeps its original terms and internal costing.

Each issued revision has a printable customer quotation (scope, unit prices, discount, 20% VAT, total, 14-day validity) and a CSV download. Neither shows cost or margin.

### Answers

Staff pick a client and ask a question. Retrieval only sees that client's documents plus shared ones. The model may only return complete sentences copied from the retrieved sections, and the server checks every quote against its source before showing anything. If one quote fails, the whole answer is withheld.

I measured it on 30 labelled questions with a 4B local model. The required sections were retrieved for 22 of 22 answerable questions, 20 of 22 got a correct cited answer, and all 8 unsupported questions were refused, with a median of 6.2 s per answer. Both misses were refusals rather than wrong answers. Details are in [docs/evaluation.md](docs/evaluation.md).

### Support desk and tasks

Client accounts see only their own organisation's requests and the public side of each conversation. They can open, reply and reopen. Staff triage, assign and resolve, and add internal notes the client never sees. Staff can also ask Answers from inside a ticket; the scope then comes from the ticket, not from the request.

The task register holds shared client tasks with status views, search and filters. Viewers can read and admins can create and edit. A version check rejects a stale edit with 409 instead of overwriting newer work.

| Supplier import review | Cited answer |
|---|---|
| ![Supplier file in review: old and new costs with the quotes using each part, a repeated pump row skipped and an unknown connector code mapped to CON-200](docs/screenshots/supplier-import.png) | ![Answers view for the Dunmore Hotel, showing the cited agreement sentence highlighted inside its source section](docs/screenshots/answers-cited-source.png) |

![Task register with status filters and the details panel for a selected task](docs/screenshots/task-register.png)

There is also a 53-second silent walkthrough of the quoting flow: [docs/screenshots/quoting-walkthrough.mp4](docs/screenshots/quoting-walkthrough.mp4).

## Run it

With Docker:

```sh
docker compose up --build
```

Open <http://127.0.0.1:8004/> for the sign-in screen and <http://127.0.0.1:8004/quoting> for Quoting. The port is bound to 127.0.0.1 only, and data persists in the `portal-data` volume. Copy `.env.example` to `.env` to change the port or the models, or to turn the support desk off.

Without Docker you need [uv](https://docs.astral.sh/uv/) and Node 22. uv sets up Python 3.14 and the dependencies:

```sh
npm ci
npm run build
SUPPORT_DESK=true uv run uvicorn app:app --host 127.0.0.1 --port 8004 --no-proxy-headers
```

On Windows PowerShell, run `$env:SUPPORT_DESK = 'true'` first and drop the prefix. The server serves the built React app and the API from one origin, so rebuild after frontend changes. Native data lives in `data/portal.db`. Without `SUPPORT_DESK=true` you get the task register, Quoting and Answers, with the two staff accounts only.

Answers needs a local [Ollama](https://ollama.com) server and a one-time index import:

```sh
ollama pull embeddinggemma:300m
ollama pull qwen3.5:4b
docker compose exec -T portal python answers_adapter.py index   # native: uv run answers_adapter.py index
```

Everything else works without Ollama. See [docs/answers.md](docs/answers.md) for more.

### Sample logins

Picking an account on the sign-in screen fills these in.

| Account | Username | Password | Access |
|---|---|---|---|
| Studio admin | `admin` | `edit-demo-2026` | Everything: task edits, ticket triage, internal notes, price book, imports and issuing quotes |
| Studio viewer | `viewer` | `view-demo-2026` | Read-only staff access; can use Answers |
| Dunmore Hotel (client) | `dunmore` | `client-demo-2026` | Dunmore Hotel support requests only |
| Bhatti Homeware (client) | `bhatti` | `client-demo-2026` | Bhatti Homeware support requests only |

On `/quoting` the sample quotation can be edited without signing in. **Open estimator demo** signs in as the admin.

To restore the sample tasks and tickets and sign everyone out, run `docker compose exec -T portal python app.py reset --yes` (native: `python app.py reset --yes`).

## How it works

```mermaid
flowchart LR
  user([Browser])
  subgraph proc["One FastAPI process, one origin"]
    spa["React app<br/>/ and /quoting"]
    core["app.py<br/>sessions, CSRF, tasks"]
    quote["quoting.py<br/>price book, quotes"]
    support["support.py<br/>tenant-scoped tickets"]
    adapter["answers_adapter.py<br/>scope + rate limits"]
  end
  pkg["scope_answers/<br/>retrieve, draft, verify"]
  db[("SQLite<br/>WAL mode")]
  ollama[("Ollama<br/>local models")]

  user --> spa
  spa -->|"JSON + CSRF token"| core
  core --> quote
  core --> support
  core --> adapter
  adapter --> pkg
  pkg -->|"embed + generate"| ollama
  core --> db
  quote --> db
  support --> db
  pkg -->|"passage index"| db

  classDef actor fill:#e3efec,stroke:#12615e,color:#12312e
  classDef svc fill:#e9eef5,stroke:#4a6b8a,color:#1d3045
  classDef store fill:#f7ecd6,stroke:#a7772b,color:#4a3510
  classDef ext fill:#efe7f5,stroke:#7a5a92,color:#3a2a48
  class user actor
  class spa,core,quote,support,adapter svc
  class db store
  class pkg,ollama ext
```

### Money and quotes

Amounts are stored as integer pence and labour is counted in quarter-hours, so there is no floating-point rounding. Every quote line is checked on the server against the current price book. Drafts carry a version number, and a save or issue based on an old version is rejected. Issuing writes an immutable snapshot of the lines and totals. A revision is a new row, which is why an issued quote never changes.

```mermaid
stateDiagram-v2
  direction LR
  state "Draft r1" as d1
  state "Issued r1 (frozen)" as i1
  state "Draft r2" as d2
  state "Issued r2 (frozen)" as i2
  [*] --> d1: new estimate
  d1 --> d1: save
  d1 --> i1: issue
  i1 --> d2: Revise quote
  d2 --> d2: save
  d2 --> i2: issue
  classDef draft fill:#e9eef5,stroke:#4a6b8a,color:#1d3045
  classDef issued fill:#e3efec,stroke:#12615e,color:#12312e
  class d1,d2 draft
  class i1,i2 issued
```

Issuing is refused while any line is under the 25% minimum, or when the price book has changed since the estimator loaded it.

### Answers

Documents are Markdown files listed in a manifest with an ID, scope, title and version. Each `##` heading becomes a citable section, and an import replaces the whole snapshot in one transaction. A question runs one scoped retrieval (a server-side scope filter, then the top four sections by cosine similarity) and one structured model call. The verifier accepts a claim only if its source was among the retrieved sections and its quote is a run of complete sentences found verbatim in that section. Otherwise the whole answer becomes `unverified`. I kept `scope_answers/` free of any web or Ollama dependency so it can be dropped into another Python app; [docs/answers.md](docs/answers.md) shows how.

### Access

Passwords use salted PBKDF2-SHA256 with 600,000 iterations. Sessions are random and server-side, rotate at login, expire after eight hours and live in HttpOnly, SameSite=Strict cookies. Every write needs a matching CSRF token and a same-origin request with a JSON body. Each client account is mapped to one client in the database, and every ticket query filters on that mapping. The app sets a strict content security policy, loads no external fonts or scripts and uses the system font stack.

### Built-in limits

Request bodies are capped at 8 KiB (100 KB for supplier CSVs). Login, session and write rates are limited per IP or per session. Answers runs one generation at a time and accepts eight questions per session per minute.

## Tests

```sh
uv run ruff check .
uv run pytest -q             # 28 tests
npm run build                # TypeScript check + production build
```

The tests cover sign-in, session rotation and expiry, password storage, the CSRF, origin and body checks, viewer write rejection, task persistence, concurrent-edit conflicts, the reset command and login throttling. For Quoting they cover import review, transactional apply, margin enforcement on issue, customer snapshots and permissions. For the support desk: client isolation, private notes, staff-only evidence, ticket-derived Answers scope, the lifecycle audit and concurrent replies. For Answers: scoped retrieval, atomic and concurrent re-imports, verbatim-quote validation, abstention and the HTTP endpoint with a stubbed model. The model-quality evaluation against a real Ollama model is separate; see [docs/evaluation.md](docs/evaluation.md).

## Limits

- Customer quotations are printed or saved as PDF through the browser's print dialog. There is no server-side PDF generation.
- Answers needs a local Ollama server with the two models above and an index import. The quality figures apply to this sample corpus and model pair. A real deployment needs its own acceptance questions.
- VAT is fixed at 20% and prices are in GBP. There is no email, accounting or supplier integration. The support desk sends no notifications, and its incident evidence is seeded sample data.
- The app only accepts requests for `127.0.0.1` or `localhost` and ships with public sample passwords. Hosting it for real users needs real accounts, HTTPS and a reverse proxy. Rate limits are kept per process, so run a single worker. Other browsers see changes after a refresh, not live.

## License

MIT. See [LICENSE](LICENSE).
