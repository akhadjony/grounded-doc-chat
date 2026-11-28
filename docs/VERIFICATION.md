# Verification

What was tested, at which level and why; the results measured in this build; what was **not**
tested; and how to check the system yourself.

## Strategy: test where the risk is

| Risk | Why it matters | Where it is tested |
| --- | --- | --- |
| Offsets drift (a quote or chunk points at the wrong characters) | Silent: a wrong highlight still "looks" fine | Unit tests from the invariants `content.slice(start, end) === chunk` and `quote === document.slice(start, end)`, on fixtures with emoji/math symbols and on 60 seeded random documents |
| The model invents or bends quotes | The core promise of the feature | Unit tests of the verifier (exact, normalized, fuzzy, rejection) and of the composer; integration and smoke checks on every answer; live runs with a real model |
| SQL, full-text search, pgvector, locks and queues behave differently from mocks | Most production bugs live in these seams | Integration tests against **real** Postgres + pgvector, Redis and BullMQ, never mocks of them |
| Streaming loses or duplicates text | Users see broken answers | Integration tests over a real HTTP server: stored answer == concatenated deltas, resume with `Last-Event-ID`, replay, fallback after expiry |
| Failure paths hang a client | The worst user experience | Tests for permanent and transient ingestion errors, model errors and retry, crash recovery (sweeper, redelivered jobs), deletion mid-answer |
| Retrieval quality | Decides whether answers are possible at all | A labelled evaluation comparing strategies with the real embedding model |
| The LLM is non-deterministic | Unit tests can't pin its behaviour | Deterministic fakes in automated tests; real models in the smoke test and the answer evaluation |

## Results

### Automated tests: 152 passing

`npm test` runs both suites (~7 s). Unit tests need nothing running; integration tests need
`docker compose up -d postgres redis`.

| Level | File | Tests | Covers |
| --- | --- | --- | --- |
| unit | `ingestion/chunker.test.ts` | 12 | sections and breadcrumbs, Setext/fences, PDF heading heuristics, merges of heading-only sections, code blocks kept whole, overlap, page mapping, surrogate-safe splits, **invariants on 60 random documents** |
| unit | `ingestion/text-input.test.ts` | 15 | media-type sniffing, strict UTF-8/UTF-16 decoding, corrupt PDF, normalization (NFC, control characters, hyphenation), page spans, sentence spans (including sentences wrapped across PDF lines) |
| unit | `answering/verify-quote.test.ts` | 11 | exact, wrong passage number, typography folding, ligatures and astral offsets, fuzzy repair, rejection of paraphrases and outside text, native spans |
| unit | `answering/inline-citations.test.ts` | 6 | `<cite>` tags split at **every** position, other `<` text, attribute variants, `【n】` references, malformed tags |
| unit | `answering/composer.test.ts` | 9 | markers after supported text, shared markers, dropped quotes → `unverified`, NOT_FOUND split across tokens, hold-back limit, model-written `[^n]` |
| unit | `answering/citable-units.test.ts` | 5 | what Claude may cite: sentences and table rows, never headings (Markdown or PDF), code by line |
| unit | `answering/anthropic-adapter.test.ts` | 14 | recorded Claude event sequence → events → composer; request shape (custom-content documents, effort, fallbacks); block ranges → exact spans; out-of-range citations; refusal; error mapping; missing key |
| unit | `answering/openai-adapter.test.ts` | 4 | SSE body in 7-byte pieces, retries before streaming, 404/401 mapping |
| unit | `answering/fake-model-and-rewrite.test.ts` | 6 | fake model behaviour; follow-up rewrite and its fallbacks |
| unit | `retrieval/*.test.ts`, `config.test.ts` | 13 | rank fusion, embedders, configuration validation |
| unit | `scripts/line-reader.test.ts` | 3 | chat CLI input: typed keys are drawn on a terminal (raw mode), piped lines are not echoed, no prompt after input ends |
| integration | `repositories.test.ts` | 8 | owner scoping, cursor pagination, state machines, one-answer-in-flight constraint, citations |
| integration | `ingestion.test.ts` | 11 | Markdown and PDF through the real queue; permanent failures without retries; transient failure → backoff → success; retries exhausted → `retryable` → manual retry; duplicate jobs; size limit; no-vector mode |
| integration | `retrieval.test.ts` | 7 | lexical, vector and hybrid paths; document order; fallbacks; small-document fast path |
| integration | `api-documents.test.ts` | 13 | JSON and multipart uploads, every upload error, 404/409/400 distinctions, retry, delete, pagination, owner isolation |
| integration | `api-chat.test.ts` | 10 | full question → SSE → persisted answer; follow-up; not_found; resume; replay; expiry fallback; 409 one-at-a-time; polling; model failure + retry; deletion mid-answer; validation |
| integration | `recovery.test.ts` | 5 | sweeper re-enqueues lost documents, leaves live jobs alone, fails dead answers and notifies streams; redelivered interrupted answers |

### End to end in Docker: smoke test

`npm run smoke` against `docker compose up` (API and worker in containers, local embedding model
baked into the image). Every answer is checked for: completion, expected `answerStatus`, streamed
text == stored text, every quote == document slice, every citation has a marker; plus PDF page
numbers and the scanned-PDF failure.

| Model | Result |
| --- | --- |
| `LLM_PROVIDER=fake` | all checks passed |
| gpt-oss 20B via Ollama (`LLM_PROVIDER=openai`) | all checks passed |
| Claude `claude-opus-5-5` (`LLM_PROVIDER=anthropic`) | all checks passed |

Excerpt of the gpt-oss run (real output):

```text
Q: How many questions does LongQA-Bench contain, and how long are its documents?
LongQA‑Bench contains **12,400 questions** and its documents average **41,000 tokens** in length.[1]
  [1] (4 Experimental Setup > 4.1 Datasets) "LongQA-Bench contains 12,400 questions over 3,100 documents with an average length of 41,000 tokens."

Q: What hardware was used to train the models?            (PDF)
The models were trained on **8 NVIDIA A100 GPUs** for 36 hours.[1]
  [1] (4 Experimental Setup > 4.3 Implementation Details, p. 2) "Models were trained on 8 NVIDIA A100 GPUs for 36 hours."
```

### Retrieval: lexical vs vector vs hybrid (measured)

`npm run eval` on the sample paper (17 chunks; the model receives the top 8), 20 questions + 3
follow-ups, 10 of them paraphrased (the question uses different words than the paper), with the
real local embedding model (bge-small-en-v1.5). "hit@8" means the passage containing the evidence
is among the 8 the model sees, which is what matters for answering.

| Strategy | hit@1 | hit@3 | hit@8 | MRR | hit@8, paraphrased only |
| --- | --- | --- | --- | --- | --- |
| lexical (Postgres full-text) | 83% | 87% | 91% | 0.859 | 80% |
| vector (bge-small, exact cosine) | 74% | 87% | **100%** | 0.821 | 100% |
| **hybrid (RRF)** | 74% | **91%** | **100%** | 0.837 | 100% |

How to read it: lexical search misses paraphrases ("drawbacks" for a section called "Limitations",
"tabular data" for "tables"); vector search finds them but ranks some exact-fact passages low (the
"2.4 times faster" passage came 8th). Hybrid keeps both kinds of question in the context. With 23
questions, differences of a few points in hit@1 or MRR are noise; the recall difference
(91% vs 100%) is the signal. Next step for ranking quality: a cross-encoder re-ranker (DESIGN.md §15).

### Answers with Claude (measured)

`npm run eval -- --answers` with `claude-opus-5-5` (effort `low`, server-side fallbacks on), the same
28 questions. The first live run showed that quotes were exact but padded: with passages sent as
plain text, the API's own sentence splitting glued heading lines (and whole tables) onto quotes. The
adapter now sends our own citable units (sentences, table rows; never headings) as content blocks.

| Metric | Before (plain-text passages) | After (our citable units) |
| --- | --- | --- |
| answered, when answerable (23) | **100%** | **100%** |
| the expected evidence was cited | **100%** | **100%** |
| `not_found`, when unanswerable (5) | **100%** | **100%** |
| answers whose quotes are all exact document text | **100%** | **100%** |
| citations / dropped unverifiable quotes | 78 / 0 | 88 / 0 |
| quotes containing a heading line | 27% | **0%** |
| median quote length | 118 chars | **93 chars** |
| median time to first text / to done | 1.1 s / 2.2 s | 1.1 s / 2.6 s |

Excerpt (after): numbers from a results table are now cited row by row.

```text
Q: And how much memory does Tidal save compared to dense attention?
… Tidal peaks at 27.5[2] GB versus 74.2[3] GB for the dense baseline …
  [2] (5 Results > 5.1 Main Results) "| Tidal (ours) | 65.4 | 27.5 | 2.4 |"
  [3] (5 Results > 5.1 Main Results) "| Dense attention | 61.3 | 74.2 | 1.0 |"
```

Each evaluation run of 28 questions costs well under one US dollar at Claude Opus 5.5 prices.

### Answers with a local model (measured)

`npm run eval -- --answers` through the running stack with gpt-oss 20B (local, Apple Silicon),
28 questions: 20 answerable, 5 unanswerable (including outside-knowledge temptations like "What is
the capital of France?"), and 3 two-turn follow-ups. Two runs; the model samples, so results vary.

| Metric | Run 1 | Run 2 (after the `【n】` fix) |
| --- | --- | --- |
| answered, when answerable (23) | 100% | 96% |
| the expected evidence was cited | 96% | 96% |
| `not_found`, when unanswerable (5) | **100%** | **100%** |
| answers whose quotes are all exact document text | **100%** | **100%** |
| citations / dropped unverifiable quotes | 26 / 0 | 26 / 2 |
| median time to first text / to done | 3.5 s / 4.2 s | 3.4 s / 4.4 s |

The misses:

- **q09, run 1** ("Which baseline needs the least resources?"): answered correctly, but cited the
  results table instead of the sentence labelled as evidence. Arguably correct; the metric is strict.
- **c03, run 2** (follow-up about throughput): the answer was correct, but the model quoted a
  *reformatted* row of a Markdown table, so verification rejected the quote and the answer was
  marked `unverified` instead of being shown as grounded. This is the designed behaviour, and it
  points at a real weakness: tables. With Claude this is solved, since table rows are citable units
  of their own (see above). For models that write their own quotes, the next step is to render table
  rows as sentences at ingestion ("BM25 retrieve-then-read: F1 57.6, peak memory 9.4 GB, throughput
  3.1 docs/s") so quotes from tables are natural sentences (DESIGN.md §12).
- In an earlier manual run, gpt-oss cited as `【7】` instead of using the protocol. That is now handled
  (dropped and counted, never shown as grounding), and the prompt shows the format explicitly.

The invariant that matters most held in every run: **no answer contained a quote that is not in the
document**.

## What is not tested, and why

| Not tested | Why / mitigation |
| --- | --- |
| The CI workflow (`.github/workflows/ci.yml`) | The repository has no remote here, so it has not run on GitHub yet. It runs the same commands as above. Its YAML was validated, its check job was rehearsed in a clean `node:24` container (npm 11.19, which blocks install scripts), and an emulated linux/amd64 build showed the x64 runtime loads |
| Load: many concurrent users, thousands of SSE connections, multiple API replicas | Designed for it (stateless API, Redis-backed streams, no sticky sessions) but not measured. Next: k6 or autocannon scripts and a Grafana board for queue depth and time to first token |
| Encrypted PDFs (`PDF_ENCRYPTED`) | No fixture (pdf-lib can't encrypt); the code maps PDF.js's `PasswordException` |
| Very large documents (hundreds of pages, 20 MB PDFs) | Limits are enforced and tested with small values; throughput at the limit wasn't measured |
| Infrastructure failures (Redis or Postgres down mid-request, failover) | Code paths exist (readiness probe, retries, sweeper, publish failures don't fail answers) but no chaos tests |
| A browser `EventSource` client | The protocol is tested with a fetch-based client that follows the same SSE spec; the snippet in INTEGRATION.md was not run in a browser |
| Answer quality beyond the sample paper | One fictional paper and 28 questions is a smoke-level evaluation, not a benchmark. Next: 100+ labelled questions over several real papers, run in CI with thresholds |

## Check it yourself

```bash
npm ci
```

```bash
npm run check
```

```bash
docker compose up -d postgres redis
```

```bash
npm run test:integration
```

End to end, without a key (fake model), with Claude, or with a local model:

```bash
LLM_PROVIDER=fake docker compose up -d --build
```

```bash
npm run smoke
```

For Claude, put `ANTHROPIC_API_KEY=...` in `.env` (keeps the key out of shell history), then:

```bash
LLM_PROVIDER=anthropic docker compose up -d --build worker
```

```bash
LLM_PROVIDER=openai OPENAI_BASE_URL=http://host.docker.internal:11434/v1 OPENAI_MODEL=gpt-oss:20b OPENAI_API_KEY=ollama docker compose up -d worker
```

```bash
npm run eval -- --answers
```

`npm run eval` alone runs the deterministic retrieval comparison (needs Postgres and the local model
cache, which `npm run eval` downloads on first use). Results are saved to `eval/results/`.

To look around by hand: `npm run chat -- test/fixtures/sample-paper.md`, the Swagger UI at
`http://localhost:3000/docs`, `GET /v1/documents/{id}/chunks` to see how a document was split, and
`docker compose logs -f worker` for one structured log line per job (ids, timings, citation and
dropped-quote counts, never document text).
