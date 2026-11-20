# Design: chat with a document

Status: implemented. This document explains what the service does, the decisions behind it and
the alternatives I rejected. The frontend contract is in [INTEGRATION.md](INTEGRATION.md), the
build order in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), the evidence that it works in
[VERIFICATION.md](VERIFICATION.md) and the corpus-scale design in [SCALING.md](SCALING.md).

## 1. The problem as I understood it

A researcher uploads a paper and asks questions about it. A useful answer must be:

- **grounded:** built only from the paper, with the passages it relies on quoted;
- **checkable:** every quote must exist in the paper, and the UI must be able to jump to it;
- **honest:** if the paper does not answer the question, say so instead of guessing;
- **conversational:** follow-ups ("and how does that compare to the baseline?") work;
- **responsive:** text appears while it is being generated.

The hard parts are not the CRUD endpoints. They are (1) turning a file into searchable passages
whose positions in the text are exact, (2) finding the right passages for a question, including
follow-ups, and (3) making the "quotes are real" promise hold even when the language model is wrong.

### Assumptions

| Assumption | Consequence |
| --- | --- |
| Documents are research papers: 5–50 pages, mostly English. Uploads up to 20 MB, up to 1.5 M characters of text. | English full-text configuration; chunking tuned for prose with headings; limits enforced at upload and after extraction. |
| One user for now, but the product is multi-user. | Every document and chat has an `owner_id`; all queries are scoped by it (see §11). |
| A chat belongs to one document. | `chats.document_id`; retrieval is always filtered to one document. |
| "Where a quote comes from" means character offsets into the text we extracted (plus section and page), not pixel positions in the original PDF. | We store the canonical extracted text and expose it at `GET /v1/documents/:id/content`, so the frontend can highlight exactly what we quote. |
| Answers take several seconds; users stay on the page but networks drop. | Answers are generated in a worker and streamed through a resumable event log, not tied to one HTTP connection. |
| Correctness of quotes matters more than recall of every possible quote. | Unverifiable quotes are dropped and counted, never shown. |

## 2. Requirements and where they are met

| Requirement | How |
| --- | --- |
| Add a document (text, Markdown; PDF optional) | `POST /v1/documents` accepts JSON or multipart; `.md`, `.txt`, `.pdf` (PDF implemented). |
| Prepare it in the background, report ready/failed | BullMQ `ingestion` queue; `documents.status` = `queued → processing → ready \| failed` with `error.code`/`error.message`. |
| Chat with follow-ups | `chats` + `messages`; history is sent to the model and follow-ups are rewritten into standalone search queries. |
| Grounded answer, real quotes, provenance, clear "not in the document" | Hybrid retrieval → model answers from passages → every quote verified against the stored text and given offsets, section and page; `answerStatus: "not_found"` when the document has no answer. |
| Receive the answer as it is produced | Server-Sent Events backed by Redis Streams (resumable with `Last-Event-ID`); polling fallback on `GET /v1/messages/:id`. |
| Runs locally with Docker Compose | `docker compose up --build` starts Postgres (pgvector), Redis, migrations, API and worker. |

## 3. Architecture

```mermaid
flowchart LR
  FE[Frontend / CLI] -- REST + SSE --> API
  subgraph API process
    API[Fastify API<br/>validation, auth context,<br/>DTOs, SSE relay]
  end
  subgraph Worker process
    ING[Ingestion worker<br/>extract → normalize → chunk → embed]
    ANS[Answer worker<br/>rewrite → retrieve → generate → verify]
    SWEEP[Sweeper<br/>recovers stuck work]
  end
  API -- enqueue jobs --> R[(Redis<br/>BullMQ queues +<br/>answer event streams)]
  R -- jobs --> ING
  R -- jobs --> ANS
  ANS -- XADD events --> R
  R -- XREAD events --> API
  API <--> PG[(PostgreSQL + pgvector<br/>documents, chunks,<br/>chats, messages, citations)]
  ING <--> PG
  ANS <--> PG
  ANS -- stream --> LLM[[LLM provider<br/>Claude / OpenAI-compatible / fake]]
  ING -- embed --> EMB[[Embedding model<br/>local bge-small / API / fake]]
  ANS -- embed query --> EMB
```

Two deployable processes share one image:

- **API** (`src/server.ts`): stateless HTTP. Validates input, writes rows, enqueues jobs, relays
  answer events over SSE. It never calls the LLM or the embedding model, so it stays fast and can be
  scaled on connection count alone.
- **Worker** (`src/worker.ts`): runs the ingestion queue, the answer queue and a periodic sweeper.
  Scales on CPU (embeddings) and on LLM concurrency.

Inside the code the boundaries follow the domain, not technical layers:

| Module | Responsibility | Depends on |
| --- | --- | --- |
| `src/ingestion` | bytes → canonical text → sections → chunks (pure) and the ingestion pipeline | `db`, `retrieval/embeddings` |
| `src/retrieval` | embedders, lexical + vector search, rank fusion | `db` |
| `src/answering` | query rewrite, prompt, LLM adapters, quote verification, answer composition, event stream | `db`, `retrieval` |
| `src/api` | routes, schemas, DTO mapping, SSE | repositories, queues, answer event reader |
| `src/db` | all SQL, migrations | `pg` |
| `src/queue` | queue names, job payloads, Redis connections | `bullmq`, `ioredis` |
| `src/maintenance` | the sweeper that recovers lost or interrupted work | `db`, `queue`, `answering/events` |
| `src/dto.ts` | row → public representation, shared by routes and SSE `done` events | `db` types |
| `src/container.ts` | composition root: builds everything from config | all of the above |

The LLM and the embedding model sit behind two small interfaces (`ChatModel`, `Embedder`). That
makes providers swappable by configuration and lets every test run with deterministic fakes.

### Lifecycle of a question

```mermaid
sequenceDiagram
  participant FE as Frontend
  participant API
  participant PG as Postgres
  participant Q as Redis (queue + stream)
  participant W as Answer worker
  participant LLM
  FE->>API: POST /v1/chats/:chatId/messages {content}
  API->>PG: lock chat, insert user msg + assistant msg (pending)
  API->>Q: enqueue answer job (jobId = assistant message id)
  API-->>FE: 202 {userMessage, assistantMessage, streamUrl}
  FE->>API: GET /v1/messages/:id/stream (SSE)
  API->>Q: XREAD BLOCK answer:{id} from Last-Event-ID or 0
  W->>Q: take job
  W->>Q: XADD status=retrieving
  W->>LLM: rewrite follow-up into standalone query (only if history)
  W->>PG: lexical + vector search on this document's chunks
  W->>Q: XADD status=generating
  W->>LLM: stream answer from passages
  loop tokens
    LLM-->>W: text / citation
    W->>W: verify quote against document text
    W->>Q: XADD delta / citation
    Q-->>API: events
    API-->>FE: SSE event (id = stream entry id)
  end
  W->>PG: persist content, citations, status=complete (one transaction)
  W->>Q: XADD done {message}
  API-->>FE: event: done, close
```

## 4. Main decisions

Each decision lists the options I considered, the trade-offs and the choice.

### 4.1 How the client receives the answer

| Option | For | Against |
| --- | --- | --- |
| Polling `GET /messages/:id` | Simplest client; works everywhere | Latency = poll interval; many requests; partial text needs server-side buffering anyway |
| WebSocket | Bidirectional, low latency | We don't need client→server messages; extra protocol, sticky sessions, more infra for proxies |
| **SSE** (`text/event-stream`) | One-directional, plain HTTP, proxy friendly, built-in reconnection with `Last-Event-ID`, trivial for browsers (`EventSource`) | One-way only (fine here); some proxies buffer (we send `X-Accel-Buffering: no` and heartbeats) |
| SSE directly from the request that generates | Lowest latency, fewest parts | Answer lost or duplicated when the connection drops; API pods do LLM work; can't resume |

**Choice: SSE, but backed by a durable per-answer event log in Redis Streams, plus polling.**
The answer is generated by a worker that appends events to `answer:{messageId}`. The SSE endpoint
just replays and tails that log. Consequences:

- A client that reconnects sends `Last-Event-ID` and receives exactly the events it missed.
- Any API instance can serve any stream (no sticky sessions); API restarts don't kill answers.
- The client can close the tab: generation finishes and the result is persisted. Polling
  `GET /v1/messages/:id` (or reopening the stream, which replays the log) shows the final answer.
- Cost: one extra Redis round trip per event. Deltas are coalesced (~50 ms) to keep events per answer low.

### 4.2 Where answers are generated: worker queue vs. the HTTP request

Generating inside the request handler is simpler, but it ties a slow, failure-prone, rate-limited
call to a connection, and it puts LLM concurrency control in the API. A BullMQ `answers` queue
gives concurrency limits per worker, crash recovery, and the decoupling that makes resumable
streams possible. The queue adds a few milliseconds of latency, which is negligible next to
time-to-first-token.

Answers are **not retried automatically by the queue**. Once text has been streamed, a silent
retry would produce a different answer under the same message. Transient provider errors are
retried *before* streaming starts by the provider SDKs (with backoff). After that, a failed answer
is reported (`error` event, `status: failed`, `retryable: true|false`) and the client can call
`POST /v1/messages/:id/retry`.

### 4.3 Retrieval strategy

| Option | For | Against |
| --- | --- | --- |
| Put the whole document in the prompt | Best recall, no retrieval errors, simple | Cost and latency grow with document length on every question; long papers exceed budgets; "search in the background" becomes pointless; weaker attribution |
| Lexical only (Postgres full-text) | No model, exact terms (method names, datasets, numbers) match well, explainable | Misses paraphrases ("drawbacks" vs "limitations") |
| Dense only (embeddings) | Matches meaning | Weak on rare exact tokens, numbers and acronyms; needs an embedding model |
| **Hybrid: lexical + dense, fused with Reciprocal Rank Fusion** | Gets both behaviours; RRF needs no score calibration between retrievers | Two queries per question; an embedding model to run |

**Choice: hybrid retrieval over structure-aware chunks, with a small-document fast path.** If a
document has no more chunks than the passage budget, every chunk is used and retrieval is skipped.
Details in §8. The choice is measured, not assumed: `npm run eval` reports hit rate and MRR for
lexical-only, vector-only and hybrid on a labelled question set. On the sample paper (23 questions,
10 paraphrased): recall of the evidence within the 8 passages the model sees is 91% lexical, 100%
vector, 100% hybrid; hybrid has the best hit@3 (91%). Lexical alone misses paraphrases ("drawbacks" vs
"limitations"), vector alone ranks some exact facts low; hybrid covers both. The set is small, so
the MRR differences are within noise (VERIFICATION.md).

### 4.4 Vector storage: pgvector vs a dedicated vector database

pgvector keeps chunks, their full-text index and their vectors in one transactional store: a
document becomes `ready` in the same transaction that writes its chunks, there is no dual-write
consistency problem, and Compose stays small. Search is always *within one document*
(tens to a few hundred chunks), so we use an **exact** cosine scan filtered by `document_id`
instead of an approximate (HNSW) index. An ANN index over the whole table would have to
post-filter by document and is slower and less accurate for this access pattern. A dedicated
vector database becomes interesting only for cross-corpus search (see SCALING.md).

### 4.5 Embedding model

| Option | For | Against |
| --- | --- | --- |
| Hosted API (OpenAI, Voyage, Cohere) | Strong quality, no CPU load | Another key, data leaves the machine, network on the ingestion path |
| **Local `bge-small-en-v1.5` (384 dims, ~34 MB, ONNX via transformers.js)** | No key, works offline, deterministic, ~10 ms per batch, good retrieval quality for its size | CPU in the worker, English-centric, weaker than large hosted models |

**Choice: local by default, pluggable.** `EMBEDDINGS_PROVIDER=local|openai|none` (`openai` speaks
the OpenAI embeddings API, so it also covers Ollama and most hosted providers). The model is
downloaded at image build time, so containers start without network. Every chunk records the model
that embedded it; retrieval only uses vectors from the configured model and falls back to lexical
search otherwise (re-embedding after a model change is a background job, see §12).

### 4.6 Making quotes trustworthy

| Option | For | Against |
| --- | --- | --- |
| Trust the model's quotes | Simple | Models paraphrase "quotes" and invent sentences, which is exactly the failure we must not ship |
| Cite passage ids only; show the whole passage | Always real | Imprecise: a 250-word passage is not a quote |
| **Model quotes, server verifies** | Precise quotes; works with any model | Needs a robust matcher |
| Provider-native citations (Claude) | The API cites the units we send (sentences, table rows) and returns their positions | Provider-specific |

**Choice: use native citations where the provider has them (Claude), an inline `<cite>` protocol
elsewhere, and verify every quote on the server regardless of source.** Verification maps each
quote to exact offsets in `documents.content` using, in order: the native span, an exact match, a
whitespace/quote/dash/case-normalized match, and a strict word-level fuzzy match (≥ 0.9). The text
we return is always `content.slice(start, end)`, never the model's string. Quotes that don't match
are dropped and counted (`meta.droppedQuotes`). An answer whose quotes were all dropped is marked
`answerStatus: "unverified"` so the UI can warn instead of presenting it as grounded.

### 4.7 Saying "the document doesn't answer this"

The system prompt requires the model to start with the sentinel `NOT_FOUND:` when the passages
don't contain the answer, followed by one sentence about what the document does cover. The
composer detects the sentinel in the first characters of the stream (it holds back about a dozen
characters, so streaming is not noticeably delayed), strips it, and sets `answerStatus: "not_found"`.
Partial answers are answered normally, and the prompt requires them to say which part is not
covered. The client therefore gets both a machine-readable status and readable text.

### 4.8 Queue: BullMQ on Redis

The preferred stack, and the right tool: retries with backoff, stalled-job detection when a worker
dies, per-queue concurrency, deduplication by job id, schedulers for the sweeper. Redis is
needed anyway for the answer event streams. Alternatives considered: `SELECT … FOR UPDATE SKIP
LOCKED` in Postgres or pg-boss (one less service, but streaming would then need LISTEN/NOTIFY,
which has no replay), and BullMQ 6's new PostgreSQL backend (too new to bet a deliverable on).

### 4.9 Other choices

- **Fastify + TypeBox type provider:** one schema per route gives runtime validation, TypeScript
  types and the OpenAPI document (`/docs`, `docs/openapi.json`) from the same source.
- **SQL with `pg`, no ORM:** full-text ranking, pgvector operators, partial unique indexes and
  row locks are central here. Plain SQL in repositories keeps them visible and reviewable.
- **Originals stored in Postgres (`bytea`):** transactional with the document row and good enough
  for 20 MB uploads. In production they would go to object storage, with a key in the row.
- **LLM default: Claude (`claude-opus-5-5`)** with native citations, adaptive thinking at `low`
  effort (chat latency matters more than deep reasoning here; configurable) and server-side refusal
  fallbacks enabled. `LLM_PROVIDER=openai` targets any OpenAI-compatible server (OpenAI, Ollama, vLLM,
  LM Studio). `LLM_PROVIDER=fake` is a deterministic extractive model for tests and offline demos.

## 5. Data model

```mermaid
erDiagram
  documents ||--|| document_sources : "original bytes"
  documents ||--o{ chunks : "split into"
  documents ||--o{ chats : "discussed in"
  chats ||--o{ messages : contains
  messages ||--o{ citations : "quotes"
  chunks |o--o{ citations : "found in"
```

| Table | Key columns | Notes |
| --- | --- | --- |
| `documents` | `id`, `owner_id`, `title`, `filename`, `media_type`, `size_bytes`, `sha256`, `status`, `error_code`, `error_message`, `attempts`, `ingestion_run`, `content`, `char_count`, `page_count`, `pages` (jsonb spans), `chunk_count`, `embedding_model`, timestamps | `content` is the canonical text every offset refers to. `status ∈ {queued, processing, ready, failed}`. |
| `document_sources` | `document_id`, `data bytea` | Original upload, kept apart so document rows stay small. |
| `chunks` | `id`, `document_id`, `ordinal`, `content`, `start_offset`, `end_offset`, `section_path text[]`, `section_title`, `page_start`, `page_end`, `token_estimate`, `search_vector tsvector` (generated), `embedding vector`, `embedding_model` | GIN index on `search_vector`. `embedding` has no fixed dimension so the model is configurable; search is an exact scan per document. |
| `chats` | `id`, `owner_id`, `document_id`, `title`, timestamps | |
| `messages` | `id`, `chat_id`, `seq`, `role`, `status`, `content`, `answer_status`, `error_code`, `error_message`, `error_retryable`, `retrieval_query`, `retrieval` (jsonb: chunk ids, ranks, scores), `provider`, `model`, `usage` (jsonb), `dropped_quotes`, `generation` (bumped by retry; part of the job id and stream key), timestamps | `UNIQUE (chat_id, seq)`. A partial unique index allows **one in-flight answer per chat**. |
| `citations` | `id`, `message_id`, `marker`, `chunk_id`, `quote`, `start_offset`, `end_offset`, `section_path`, `page_start`, `page_end`, `match_type` | `marker` is the number used in `[^n]` in the answer text. |

Design notes:

- **Status as `text` + `CHECK`** rather than Postgres enums: adding a state is a one-line migration.
- **`seq` per chat** gives a stable order independent of clock skew. The chat row is locked while
  messages are inserted, so concurrent sends can't collide.
- **The one-answer-at-a-time rule is enforced by the database** (partial unique index on
  `messages(chat_id) WHERE role='assistant' AND status IN ('pending','streaming')`), not just by
  application code. A second send while an answer is running is a `409 ANSWER_IN_PROGRESS`.
- **Citations keep their own copy of offsets and section.** Reprocessing a document replaces its
  chunks (`chunk_id` becomes `NULL` through `ON DELETE SET NULL`), but old answers stay readable.
- **`retrieval` on the message** records which chunks were used, with ranks. That is useful for
  debugging "why did it answer that" and for offline evaluation.

## 6. API

Resource-oriented REST under `/v1`. Full shapes, events and an end-to-end example are in
[INTEGRATION.md](INTEGRATION.md); the OpenAPI document is served at `/docs` and committed as
[openapi.json](openapi.json).

| Method & path | Purpose |
| --- | --- |
| `POST /v1/documents` | Upload (multipart `file` or JSON `{title, content, mediaType}`) → `202` + document |
| `GET /v1/documents` · `GET /v1/documents/:id` | List / status (`queued`, `processing`, `ready`, `failed` + error) |
| `GET /v1/documents/:id/content` | Canonical text and page spans, for highlighting quotes |
| `GET /v1/documents/:id/chunks` | Inspect how the document was split (debugging, evaluation) |
| `POST /v1/documents/:id/retry` · `DELETE /v1/documents/:id` | Re-run failed ingestion / delete everything |
| `POST /v1/documents/:id/chats` · `GET /v1/documents/:id/chats` | Start / list chats about a document |
| `GET /v1/chats/:id` | Chat with all messages and citations |
| `POST /v1/chats/:id/messages` | Ask → `202` with the user message, the pending assistant message and `streamUrl` |
| `GET /v1/messages/:id` | Message status/content (polling) |
| `GET /v1/messages/:id/stream` | SSE: `status`, `delta`, `citation`, `done`, `error` |
| `POST /v1/messages/:id/retry` | Regenerate a failed answer |
| `GET /health` · `GET /ready` | Liveness / readiness (Postgres + Redis) |

Conventions: JSON camelCase; ISO-8601 timestamps; UUID ids; errors are always
`{ "error": { "code", "message", "details"? } }`; `202 Accepted` for anything that continues
in the background, with a `Location` header; `Retry-After` on documents that are still processing.

## 7. Background processing

### 7.1 Ingestion

```mermaid
stateDiagram-v2
  [*] --> queued: upload accepted
  queued --> processing: worker picks job
  processing --> ready: chunks + vectors committed
  processing --> processing: transient error, retry with backoff (attempts ≤ 3)
  processing --> failed: permanent error, or retries exhausted
  failed --> queued: POST /retry
```

Steps in `ingestDocument()`:

1. **Claim:** `queued|processing → processing`, `attempts += 1`. If the document is already
   `ready`, deleted, or belongs to a newer `ingestion_run`, the job exits (idempotent, safe to replay).
2. **Extract:** UTF-8 decode (strict) for text/Markdown, PDF text per page via PDF.js (`unpdf`).
3. **Normalize:** BOM, line endings, control characters, Unicode NFC, PDF hyphenation repair,
   whitespace. The result is the canonical text.
4. **Validate:** empty text → `EMPTY_DOCUMENT` (for PDFs: "no extractable text, probably scanned");
   longer than the limit → `DOCUMENT_TOO_LARGE`.
5. **Chunk:** sections from headings → paragraphs → sentences, packed into ~1,100-character chunks
   with a one- or two-sentence overlap (§8).
6. **Embed:** batches of 32 with the configured embedder (skipped with `EMBEDDINGS_PROVIDER=none`).
7. **Commit (one transaction):** delete old chunks, insert new ones, set `content`, counts,
   `embedding_model`, `status = ready`.

**Failure handling.** Errors are classified:

| Class | Examples | Behaviour |
| --- | --- | --- |
| Permanent | unsupported format, invalid UTF-8, empty, too large, encrypted/unreadable PDF | `failed` immediately (`UnrecoverableError`, no retries) with a specific `error.code` |
| Transient | database or Redis hiccup, embedding API timeout or 5xx | BullMQ retries with exponential backoff (2 s, 4 s, …, 3 attempts). The document stays `processing`; `attempts` is visible. After the last attempt: `failed` with `INGESTION_FAILED`/`EMBEDDING_FAILED`, `retryable: true` |
| Crash | worker killed mid-job | BullMQ detects the stalled job (lock expiry) and re-queues it; the pipeline is idempotent |
| Lost job | enqueue failed after the row was written, Redis data loss | The **sweeper** (every 60 s) re-enqueues `queued` documents older than 2 minutes and `processing` ones untouched for 10 minutes. The job id is `{documentId}_{ingestionRun}`, so re-enqueueing a job that still exists is a no-op |

The upload endpoint writes the row first and enqueues second. If enqueueing fails, the request
still returns `202` (the row is durable and the sweeper will enqueue it), and the failure is
logged. A transactional outbox would close this window completely; the sweeper gives the same
guarantee with a small delay and less machinery.

### 7.2 Answer generation

1. **Claim:** `pending → streaming`. A message already `complete`/`failed` exits (idempotent).
2. Emit `status: retrieving`; load the last 6 messages of history.
3. **Standalone query:** with history, the model rewrites the follow-up into a self-contained
   search query (low effort, short output). On error or timeout (8 s), fall back to
   "previous question + current question". Without history, the question is the query.
4. **Retrieve** 8 passages (§8). Emit `status: generating` with the passage count.
5. **Stream** the model's answer through the composer, which strips the not-found sentinel,
   verifies quotes, numbers them and inserts `[^n]` markers. Events go to the Redis stream,
   with deltas coalesced roughly every 50 ms.
6. **Persist** content, `answer_status`, citations, usage and retrieval info in one transaction,
   then emit `done` with the final message. `done` is authoritative: clients replace their
   streamed state with it.

Failures: provider errors are mapped to stable codes (`LLM_RATE_LIMITED`, `LLM_UNAVAILABLE`,
`LLM_REFUSED`, `LLM_AUTH`, `GENERATION_TIMEOUT`, …) with a `retryable` flag. A model refusal that
survives server-side fallbacks discards the partial text (as the provider requires). Every failure
persists `status: failed` and emits an `error` event, so a waiting client is never left hanging.
The sweeper fails answers stuck in `pending`/`streaming` for more than 5 minutes
(`GENERATION_INTERRUPTED`), which covers a worker that died mid-answer.

## 8. Text retrieval

**Canonical text first.** Everything (chunks, quotes, offsets) is defined against one normalized
string stored in `documents.content`. Normalization happens once, before chunking, so offsets never
need translating.

**Structure-aware chunking** (`src/ingestion/chunker.ts`):

1. *Sections:* Markdown ATX/Setext headings (ignored inside fenced code). For PDFs and plain text, a
   conservative heading detector for numbered headings ("3.2 Training data"), all-caps headings
   ("ABSTRACT") and common paper sections ("Abstract", "References"). Each chunk records its heading
   breadcrumb (`["3 Method", "3.2 Training data"]`), so answers can say where a quote is.
2. *Units:* paragraphs; a paragraph longer than the target is split into sentences with
   `Intl.Segmenter` (locale-aware, gives offsets, no dependency); a sentence longer than the
   maximum is split on whitespace. Fenced code blocks are kept whole when possible.
3. *Packing:* units are packed up to ~1,100 characters (max 1,600), never across a section boundary.
   The next chunk starts with the last one or two sentences of the previous one (≤ 200
   characters of overlap), so a fact spanning a boundary is retrievable from either side.
   A heading-only section is merged into the next chunk instead of becoming an empty chunk.
4. *Invariant:* `content.slice(start, end) === chunk.content` is checked by tests on every fixture.

Why ~1,100 characters (~275 tokens): small enough that a passage is about one idea (precise quotes,
precise retrieval), big enough to carry context, and well under the embedding model's 512-token
window, even with the section breadcrumb prepended for embedding (contextual chunk headers).

**Indexing:**

- *Lexical:* a generated `tsvector` column, section title weighted `B` and body weighted `A`,
  English stemming, GIN index.
- *Dense:* embedding of `"{document title}\n{section path}\n\n{chunk text}"`; query embeddings use
  the model's query instruction ("Represent this sentence for searching relevant passages: ").

**Query time** (`src/retrieval/retriever.ts`):

1. The search query is the question or its standalone rewrite (§7.2).
2. *Lexical:* the query's stemmed lexemes are OR-ed (`plainto_tsquery` ANDs every word, which makes
   natural-language questions match nothing), ranked with `ts_rank` (length-normalized), top 40.
3. *Dense:* exact cosine distance over the document's chunks, top 40.
4. *Fusion:* Reciprocal Rank Fusion, `score = Σ 1 / (60 + rank)`. It uses ranks only, so the two
   incomparable score scales never need calibrating.
5. The top 8 are given to the model **in document order** with labels, section and page:
   reading order helps the model, and labels let it cite.

**Small-document fast path:** if the document has ≤ 8 chunks, all of them are used.

## 9. Grounding and citations

The model is told to use only the passages, to cite every factual statement, to treat passage text
as data rather than instructions (prompt-injection defence), and to use the `NOT_FOUND:` sentinel.

- **Claude:** each passage is sent as a custom-content `document` with `citations.enabled`, whose
  text blocks are our **citable units**: prose sentences, single table rows and code lines, never
  heading lines (`src/answering/citable-units.ts`). The API cites whole blocks and returns block
  ranges, which map to exact offsets. We first sent passages as plain text and let the API split
  sentences itself. In the first live run, 27% of quotes then started with Markdown headings
  ("## 4 Setup ### 4.1 Datasets LongQA-Bench contains…") and a results table came back as one huge
  "sentence". With our own units, Claude cites individual table rows. The adapter holds a block's
  citations until the block ends, so markers land *after* the text they support.
- **OpenAI-compatible models:** the prompt asks for `<cite passage="3">exact words</cite>` right
  after the supported sentence. A streaming parser removes the tags from the visible text (even when
  a tag is split across many tokens) and turns them into citation events.
- **Verification (all providers):** native span → exact substring in the cited passage → exact
  substring in any other retrieved passage (models sometimes cite the wrong passage number) →
  normalized match → fuzzy word-level match ≥ 0.9 (5+ words). Quotes must come from the passages the
  model was given; quotes shorter than 3 words are rejected (too easy to match by accident). Identical
  spans reuse the same marker.
- **Off-protocol citations:** some models fall back to their training format (gpt-oss writes `【7】`).
  The parser turns such quote-less references into citations that fail verification: they are
  removed from the text and counted, never shown as grounding (found in a live run, see AI_AGENTS.md).

What the client receives for each citation: `marker`, `quote` (exact document text), `start`/`end`
offsets into `GET /v1/documents/:id/content`, `chunkId`, `section` breadcrumb, `pageStart`/`pageEnd`
(PDFs), and `matchType` (`exact`, `normalized`, `fuzzy`).

## 10. Answer delivery

SSE event types (full payloads in INTEGRATION.md):

| Event | Payload | Meaning |
| --- | --- | --- |
| `status` | `{phase: "retrieving" \| "generating", passages?}` | Progress, for "Searching the paper…" UI |
| `delta` | `{text}` | Append to the answer. Contains `[^n]` markers |
| `citation` | `Citation` | Sent right before the delta containing its marker |
| `done` | `{message}` | Final, persisted message: replace streamed state with it |
| `error` | `{code, message, retryable}` | Generation failed; discard partial text |

Every event carries `id:` (the Redis stream entry id). The server sends `retry: 2000` and a
heartbeat comment every 15 s. Streams expire one hour after the answer finishes. After that, the
SSE endpoint synthesizes `done`/`error` from Postgres, so the endpoint works for any message, at any
time.

## 11. Access control (designed in, single user for now)

- Every `documents` and `chats` row has `owner_id`. Repositories take an `ownerId` argument and
  filter by it. Messages are reached only through their chat.
- `src/api/auth.ts` is the seam: today it sets `request.user = { id: DEFAULT_USER_ID }`
  (`AUTH_MODE=single-user`). `AUTH_MODE=header` reads `X-User-Id`, which exists only to test
  isolation; it is not authentication. In production this plugin would verify the product's session
  cookie or a JWT and set the same field. Nothing else changes.
- Resources owned by someone else return **404**, not 403, so ids can't be probed.
- `EventSource` can't send custom headers. With cookie sessions that is fine. With bearer tokens,
  the stream endpoint would accept a short-lived signed token minted by `POST …/messages`.
- Next steps for real multi-tenancy: a `workspaces` table with memberships (documents belong to a
  workspace; sharing is membership), Postgres row-level security as defence in depth, and per-user
  rate limits on question volume (LLM cost).

## 12. Edge cases

Handled (each one has a test or a check in the smoke script, see VERIFICATION.md):

| Case | Behaviour |
| --- | --- |
| Empty or whitespace-only document | `failed`, `EMPTY_DOCUMENT` (JSON uploads are rejected with `400` up front) |
| Binary file renamed `.txt`, invalid UTF-8 | `failed`, `INVALID_ENCODING` |
| Unsupported type (`.docx`, images) | `415 UNSUPPORTED_MEDIA_TYPE` at upload |
| Upload too large / text too long after extraction | `413 PAYLOAD_TOO_LARGE` / `failed`, `DOCUMENT_TOO_LARGE` |
| Scanned PDF (no text layer), encrypted PDF, corrupt PDF | `failed` with `EMPTY_DOCUMENT` ("no extractable text"), `PDF_ENCRYPTED`, `PDF_UNREADABLE` |
| Question before the document is ready / after it failed | `409 DOCUMENT_NOT_READY` / `409 DOCUMENT_FAILED` with the reason |
| Second question while an answer is still streaming | `409 ANSWER_IN_PROGRESS` (enforced by a unique index) |
| Follow-up with pronouns ("what about its limitations?") | History-aware query rewrite before retrieval; history also given to the model |
| Question the document can't answer | `answerStatus: "not_found"` plus an explanation, no invented answer |
| Model misquotes, paraphrases or cites the wrong passage | Repaired to the real text when the match is strong, otherwise dropped and counted; `unverified` if nothing survives |
| Document text tries to instruct the model (prompt injection) | Passages are delimited data and the system prompt says to ignore instructions in them; quotes are verified regardless |
| Client disconnects mid-answer | Generation continues and is persisted; reconnect with `Last-Event-ID` or poll |
| Worker crash mid-ingestion / mid-answer | Stalled-job recovery + idempotent pipeline / sweeper fails the answer with `GENERATION_INTERRUPTED` |
| LLM rate limit, outage, refusal | SDK retries with backoff before streaming starts, then `failed` with `LLM_RATE_LIMITED` / `LLM_UNAVAILABLE` / `LLM_REFUSED` and `retryable` |
| Document deleted while an answer is generating | Cascade delete; the worker notices the missing rows and stops quietly |
| Non-ASCII text, emoji, math symbols in offsets | Offsets are UTF-16 indices end to end; tests cover astral characters |
| Model writes `[^1]`-like text itself | Escaped before markers are inserted, so markers are unambiguous |

Not handled yet, and how I would do it:

| Case | Plan |
| --- | --- |
| Scanned PDFs (OCR), tables, figures, equations | OCR (Tesseract or a vision model) in the extract step; layout-aware PDF parsing that keeps table cells together |
| Highlighting inside the original PDF, not just the text | Keep PDF.js text-item coordinates per character range, return bounding boxes with each citation |
| Non-English documents | Detect language at ingestion; store the `regconfig` per document; multilingual embedding model |
| Very long chats | Today: last 6 messages. Next: rolling summary of older turns |
| Changing the embedding model | Chunks record `embedding_model`; a re-embed job would backfill vectors per document, and retrieval already falls back to lexical for mismatched models |
| Cancelling an answer | `POST /v1/messages/:id/cancel` setting a Redis flag that the worker checks between deltas |
| Duplicate uploads | `sha256` is stored; deduplicate per owner and reuse chunks |
| Per-user quotas and rate limits | Token bucket per user on `POST …/messages`; budget per workspace |

## 13. Observability and operations

- Structured JSON logs (pino) with `requestId`, `documentId`, `chatId`, `messageId`, `jobId`.
  Document text, questions and answers are never logged.
- Each assistant message stores `provider`, `model`, token `usage` and the retrieval trace,
  which is enough for cost dashboards and offline quality review.
- `/health` (process up) and `/ready` (Postgres and Redis reachable) for orchestration.
- Graceful shutdown: the API stops accepting connections and closes SSE streams; workers finish
  the current jobs (BullMQ `close()`) before exiting.
- Next: Prometheus metrics (queue depth, ingestion duration, time-to-first-token, dropped-quote
  rate) and OpenTelemetry traces across API → queue → worker (BullMQ supports trace propagation).

## 14. Security and privacy

- Parameterized SQL only; uploads are size-limited and parsed as data (no file-system paths
  from user input); type allow-list.
- Secrets only from the environment; nothing secret is logged.
- No dependency runs code at install time: `allowScripts` in `package.json` denies the four install
  scripts in the tree (native code comes from prebuilt platform packages), and `npm ci` installs
  exactly the lockfile.
- Prompt injection from documents is contained: the model has no tools and no access beyond the
  passages, its output is post-processed, and quotes are verified against stored text.
- CORS is configurable (`CORS_ORIGIN`). Authentication is out of scope (§11).

## 15. What I would do next

1. BM25 ranking (ParadeDB `pg_search` or an in-app scorer) instead of `ts_rank_cd`, which has no IDF.
2. A cross-encoder re-ranker over the fused top 30 (largest quality gain per effort in my experience).
3. Contextual retrieval: a one-line, LLM-written summary of each chunk's context, prepended
   before embedding.
4. Larger labelled evaluation set and a CI job that fails when retrieval hit rate drops.
5. Object storage for originals, transactional outbox for enqueues, metrics and tracing.
