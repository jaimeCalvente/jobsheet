# Jobsheet Answers

A signed-in staff member picks a client, asks a question and can open the clauses behind the answer. Each answer costs one retrieval and at most one model call. Both staff roles can read every client. The task register, Quoting and the support queue don't depend on Ollama or the knowledge index.

## Run it

You need a local Ollama server with the two models installed on the host. From the repository root:

```sh
ollama pull embeddinggemma:300m
ollama pull qwen3.5:4b
docker compose up -d --build
docker compose exec -T portal python answers_adapter.py index
```

Open <http://127.0.0.1:8004>, sign in as Studio viewer and select **Answers** in the sidebar. The client list at the top of the page switches the active client. In the sample corpus, the Dunmore Hotel and Bhatti Homeware have their own scope documents; Lomax Architects and Kirkby Books only see the shared studio handbook. With the support desk enabled (the Compose default), the index command loads 12 sections from `knowledge/manifest-support.json`. Without it, it loads 9 sections from `knowledge/manifest.json`.

For a native run, start the app as the README describes, then run `python answers_adapter.py index` from the repository root. Docker Desktop reaches Ollama at `http://host.docker.internal:11434` and native Python uses `http://127.0.0.1:11434`. Set `ANSWERS_MODEL_URL` to use a different server you trust; it receives the question and the retrieved passages. With the default local setup there is no per-request API fee.

## What happens on a question

```mermaid
sequenceDiagram
  autonumber
  actor Staff as Staff browser
  participant API as answers_adapter
  participant Index as Passage index (SQLite)
  participant LLM as Ollama
  Staff->>API: POST /api/answers (client_id, question)
  API->>API: Check session, CSRF and rate limit
  API->>Index: retrieve(scope, question)
  Index->>LLM: Embed the question
  LLM-->>Index: Vector
  Index-->>API: Top 4 sections in scope
  alt No sections in scope
    API-->>Staff: insufficient
  else Sections found
    API->>LLM: Question + passages, JSON schema
    LLM-->>API: Claims (source ID + quote)
    API->>API: Verify each quote verbatim
    alt Every quote verified
      API-->>Staff: answered, with sources
    else No claims returned
      API-->>Staff: insufficient
    else Any quote fails
      API-->>Staff: unverified, no claims
    end
  end
```

A model error returns HTTP 503 instead of a result, and asking again retries.

## Use it in another application

`scope_answers/` is a small Python package with no FastAPI, React, Ollama or Jobsheet dependency. Add it to another project with `uv add /path/to/jobsheet`. That installs only the library and its three dependencies (`langchain-core`, `langgraph`, `pydantic`); the app's own dependencies are in separate uv dependency groups that are never published. It takes two inputs: a passage index and a LangChain chat model that supports structured JSON output. You can also pass a server-side system prompt with business-specific guidance. Jobsheet keeps its own rules in `answers_adapter.py`, which is a complete example of wiring an application's identity, data and model settings to the package.

1. Write a Markdown corpus and a manifest. Each `##` heading starts a citable passage. Each manifest entry has a stable document ID, a scope, a title, a version and a relative file path. A scope can stand for a customer, a product or a department. A null scope makes the document visible to everyone who can use the index.
2. Use the host application's own sign-in and membership checks. Resolve the requested record to an authorised scope on the server and pass only that scope to retrieval. In Jobsheet every staff member can read every client; a client-facing site should derive the scope from its membership records.
3. Wire up the two components below. A site that isn't written in Python can call a private Python endpoint from its backend and render the same JSON. Keep model access and scope checks on the server.

```python
from scope_answers.index import PassageIndex
from scope_answers.workflow import build_workflow

# At import time, with a LangChain Embeddings provider and a pathlib.Path.
index = PassageIndex(database_path, embeddings, embedding_id="my-model-v1")
index.import_manifest(manifest_path)

# Compile once at startup. Invoke only after the host has authorised this scope.
workflow = build_workflow(index, chat_model)
result = workflow.invoke({"scope": authorized_scope, "question": question})["result"]
```

Jobsheet calls a same-origin `POST /api/answers` with the session cookie, the CSRF header and a body like `{"client_id":1,"question":"How many revisions are included?"}`. Support tickets use `POST /api/tickets/{id}/answers`, which takes only a question and derives the scope from the ticket's client. The response has a status and zero or more claims. Each claim has the answer text, the quote and its source (ID, title, version, section and body). Render source fields as text. The browser expands the returned passage itself, so there is no separate document endpoint.

## Operating limits

- One application process and one replica. The adapter allows one generation at a time and eight questions per session per minute. A busy server returns HTTP 429.
- Up to 256 short, trusted sections of 1 to 1,600 characters each. The scope filter runs on the server before exact cosine ranking. The model sees at most four passages and may generate up to 680 tokens. If you swap the models, check language coverage and context size.
- An import is a full snapshot. It is validated and embedded first, then the rows are replaced inside one SQLite transaction. Importing the same files again reuses the saved digest, and removed or superseded sections disappear together. Keep the manifest in version control, back up SQLite with its online backup API, and re-import with a new embedding identifier after changing the embedding model.
- A question the documents don't answer returns `insufficient`. A citation ID or quote that fails verification returns `unverified` and suppresses every claim. Quotes must be complete sentences found verbatim in the cited section, so a clipped qualifier can't change the meaning. Someone should still read the clause before committing to anything.
- Logs record elapsed milliseconds, chat token counts, the outcome and the exception type. Questions, excerpts and generated text are not logged. Leave external tracing off for private documents.
- The app binds to loopback and uses published sample credentials. Put the module behind real staff authentication, per-scope authorisation and HTTPS before importing private records, and keep Ollama private.

## Verify

`python -m pytest -q` runs the tests that don't need a model: index snapshots, scope filtering, verbatim-quote validation, abstention and the HTTP endpoints with a stubbed model. The live evaluation against Ollama is described in [evaluation.md](evaluation.md).
