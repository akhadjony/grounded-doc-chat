# Grounded Doc Chat: chat with a document

A backend that lets a researcher upload a paper (Markdown, text or PDF), prepares it in the
background, and answers questions about it. Answers are streamed as they are produced, quote the
passages they rely on, and **every quote is verified against the stored document text** before the
client sees it. When the document doesn't answer a question, the client is told so explicitly.

Node.js 24 · TypeScript · Fastify · BullMQ · PostgreSQL + pgvector · Redis · Docker Compose ·
Claude (default) or any OpenAI-compatible model (OpenAI, Ollama, vLLM).

| Read this | For |
| --- | --- |
| [docs/DESIGN.md](docs/DESIGN.md) | The problem, assumptions, options and trade-offs, architecture, data model, background processing, retrieval, edge cases |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | Frontend spec: endpoints, shapes, SSE events, rendering citations, errors, an end-to-end example |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | How the work was split and ordered, and why |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | What is tested at which level, measured results, what isn't tested, how to check it yourself |
| [docs/AI_AGENTS.md](docs/AI_AGENTS.md) | How coding agents were used: rules, delegation, mistakes and how they were caught |
| [docs/SCALING.md](docs/SCALING.md) | Bonus: the design for a corpus of a million documents |
| [docs/openapi.json](docs/openapi.json) | OpenAPI 3.1 (also served at `http://localhost:3000/docs`) |

## Quick start

Prerequisites: Docker (with Compose v2). Node.js 24 is only needed for the test suite and scripts.

```bash
cp .env.example .env
```

Pick a language model in `.env` (details [below](#choosing-the-language-model)). The default is
Claude: set `ANTHROPIC_API_KEY=` in `.env` to your key (or `export ANTHROPIC_API_KEY=...` in your
shell). No key at hand? `LLM_PROVIDER=fake` runs everything offline.

```bash
docker compose up --build
```

This starts PostgreSQL (pgvector), Redis, a one-shot migration job, the API on
`http://localhost:3000` and the worker. The first build downloads the local embedding model
(~34 MB) into the image, so containers need no network access for embeddings afterwards.

Then, from another terminal:

```bash
npm ci
```

```bash
npm run smoke
```

The smoke test uploads the sample paper and a PDF, asks questions, follows up, asks something the
paper doesn't cover, and checks the grounding invariants on every answer (it prints ✓/✗ and exits
non-zero on failure). To chat yourself:

```bash
npm run chat -- test/fixtures/sample-paper.md
```

Or with curl (see [INTEGRATION.md](docs/INTEGRATION.md#example-from-upload-to-answer-with-curl)):

```bash
curl -F file=@test/fixtures/sample-paper.md http://localhost:3000/v1/documents
```

## Choosing the language model

| Provider | `.env` | Notes |
| --- | --- | --- |
| **Claude** (default) | `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY=...` | `claude-opus-5-5` with native citations over our own citable units (sentences, table rows), adaptive thinking at `ANTHROPIC_EFFORT=low`, server-side refusal fallbacks (`ANTHROPIC_FALLBACKS=true`). Override the model with `ANTHROPIC_MODEL`. Tested live; results in [VERIFICATION.md](docs/VERIFICATION.md) |
| **Local model with Ollama** | `LLM_PROVIDER=openai`, `OPENAI_BASE_URL=http://host.docker.internal:11434/v1`, `OPENAI_MODEL=gpt-oss:20b`, `OPENAI_API_KEY=ollama` | Install [Ollama](https://ollama.com), run `ollama pull gpt-oss:20b` (13 GB; needs ~16 GB of free RAM) and keep `ollama serve` running. Tested with gpt-oss 20B |
| **OpenAI or any compatible server** | `LLM_PROVIDER=openai`, `OPENAI_API_KEY=...`, `OPENAI_MODEL=...` | `OPENAI_BASE_URL` defaults to OpenAI; vLLM and LM Studio work the same way |
| **Offline demo** | `LLM_PROVIDER=fake` | A deterministic extractive answerer. No key, instant. For trying the plumbing, not for quality |

Secrets can also come from your shell (`export ANTHROPIC_API_KEY=...`); Compose passes the
variables listed in `docker-compose.yml` through to the containers.

Embeddings default to a local model (`EMBEDDINGS_PROVIDER=local`, bge-small-en-v1.5, CPU, no key).
`EMBEDDINGS_PROVIDER=openai` uses any OpenAI-compatible `/embeddings` endpoint, and `none` disables
vector search (full-text only). All settings, with defaults, are in [.env.example](.env.example) and
[src/config.ts](src/config.ts).

## Tests

```bash
npm run test:unit
```

The unit suite needs nothing running. It covers chunking invariants (including 60 seeded random
documents), quote verification, the streaming citation parser, the answer composer and the model
adapters against recorded event sequences.

```bash
docker compose up -d postgres redis
```

```bash
npm run test:integration
```

Integration tests use real Postgres and Redis (a separate `docchat_test` database and Redis DB 15),
the real BullMQ queues, and a real HTTP server with SSE. They use deterministic fakes for the
language and embedding models.

```bash
npm run check
```

`check` runs typecheck + lint + unit tests. `npm run eval` compares lexical, vector and hybrid
retrieval on a labelled question set; `npm run eval -- --answers` also evaluates answers through
the running stack. Results and how to read them are in [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Local development without Docker for the app

```bash
docker compose up -d postgres redis
```

```bash
npm run migrate
```

```bash
npm run dev:api
```

```bash
npm run dev:worker
```

## Project layout

```text
src/
  api/          Fastify app: routes, schemas (validation + OpenAPI), auth seam, SSE relay
  ingestion/    extract -> normalize -> sections -> chunks (pure), pipeline, worker, upload service
  retrieval/    embedders (local / OpenAI-compatible / fake), full-text + vector search, RRF
  answering/    prompt, model adapters, quote verification, composer, event log, pipeline, worker
  maintenance/  sweeper that recovers lost or interrupted work
  db/           all SQL: pool, migrator, repositories
  queue/        BullMQ queues and Redis connections
  container.ts  composition root;  server.ts / worker.ts / migrate.ts  entrypoints
migrations/     append-only SQL migrations
test/unit/      no external dependencies
test/integration/  real Postgres, Redis, queues and HTTP
scripts/        smoke test, evaluation, CLI chat, OpenAPI export, PDF fixture generator
eval/           labelled evaluation questions (results land in eval/results/, git-ignored)
docs/           design, integration spec, plan, verification, agent notes, scaling
```

## Troubleshooting

- **Port in use:** set `API_PORT`, `POSTGRES_PORT` or `REDIS_PORT` before `docker compose up`.
- **Answers fail with `LLM_AUTH`:** the worker has no API key. Check without printing it:
  `docker compose exec worker sh -c 'test -n "$ANTHROPIC_API_KEY" && echo set || echo missing'`.
- **Ollama not reachable from containers:** keep `ollama serve` running on the host. Docker Desktop
  routes `host.docker.internal` to the host; on Linux, Compose adds the `host-gateway` mapping.
- **Logs:** `docker compose logs -f worker` (structured JSON; document text and questions are never logged).
