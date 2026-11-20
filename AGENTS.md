# AGENTS.md: rules for coding agents working in this repository

This file is the single source of instructions for AI coding agents (Claude Code reads it through
`CLAUDE.md`; Cursor/Codex/others read it directly). Humans should find it useful too.

## What this service is

A backend that lets a researcher add a document (Markdown, plain text, PDF), prepares it in the
background, and answers questions about it with streamed answers whose quotes are verified
against the stored document text. Read `docs/DESIGN.md` before changing behaviour.

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` |
| Start dependencies | `docker compose up -d postgres redis` |
| Full stack | `docker compose up --build` |
| Typecheck / lint | `npm run typecheck` / `npm run lint` |
| Unit tests (no Docker needed) | `npm run test:unit` |
| Integration tests (needs Postgres + Redis) | `npm run test:integration` |
| Everything an agent must run before committing | `npm run check` and, if you touched `src/db`, `src/queue`, `src/api`, a pipeline or a worker, `npm run test:integration` |
| Regenerate the OpenAPI file after API changes | `npm run openapi` |

## Architecture boundaries (do not cross them)

- `src/api/**` handles HTTP only: validation, auth context, mapping rows to DTOs, SSE plumbing.
  No SQL and no LLM calls here; call repositories and enqueue jobs.
- `src/db/**` is the **only** place that contains SQL. Repositories return typed rows.
- `src/ingestion/**`, `src/retrieval/**` and `src/answering/**` are the domain modules. Pure functions
  (extract, normalize, chunk, verify, compose, fuse) must stay free of I/O so they can be unit-tested.
- Provider SDKs (`@anthropic-ai/sdk`, HTTP calls to OpenAI-compatible servers,
  `@huggingface/transformers`) are imported **only** inside their adapter files under
  `src/answering/llm/` and `src/retrieval/embeddings/`. Everything else depends on the
  `ChatModel` / `Embedder` interfaces.
- `src/container.ts` is the composition root. Wire new dependencies there, not with module singletons.

## Invariants that must never break

1. **Chunk offsets:** `document.content.slice(chunk.start_offset, chunk.end_offset) === chunk.content`.
2. **Quotes are real:** every persisted citation satisfies
   `document.content.slice(citation.start_offset, citation.end_offset) === citation.quote`.
   The quote text always comes from the document, never from the model.
3. Offsets are **UTF-16 code unit** indices (JavaScript string indices) into `documents.content`.
4. Every API error uses the envelope `{ "error": { "code", "message", "details"? } }` with a stable,
   documented `code`.
5. Migrations in `migrations/` are append-only. Never edit a migration that has been committed.
6. Owner scoping: every repository read/write for documents and chats takes an `ownerId`.
   A resource that belongs to someone else is reported as 404, never 403.

## Testing rules

- Every behaviour change ships with a test at the lowest level that can catch the bug.
- Unit tests must not need network, Docker or model downloads. Use `FakeChatModel` and `FakeEmbedder`.
- Integration tests use real Postgres and Redis (from `docker compose`), never mocks of them.
- Never call a real LLM from the automated test suite. Live checks live in `scripts/smoke.ts` and `scripts/eval.ts`.
- Never weaken or delete an assertion to make a test pass. If a test is wrong, explain why in the commit message.

## Code style

- TypeScript `strict`, ES modules, Node 24. No `any`: use `unknown` and narrow it.
- Small modules with one responsibility, named exports, explicit return types on exported functions.
- Errors: throw `AppError` (`src/errors.ts`) with a stable code. Ingestion permanent failures throw
  `PermanentIngestionError`. Don't throw strings.
- Logging: structured pino logs with ids (`documentId`, `chatId`, `messageId`, `jobId`).
  **Never log document text, questions, answers or secrets.**
- Comments explain *why*, not what.

## Workflow expected from agents

1. Read the relevant section of `docs/DESIGN.md` and the code you will touch.
2. State a short plan (files, tests) before editing.
3. Write or update the test first when the behaviour is specified, then implement.
4. Run the checks listed above and read the output. Do not claim success without it.
5. Commit with Conventional Commits (`feat(ingestion): ...`, `fix(api): ...`, `docs: ...`, `test: ...`).
6. If you change an endpoint, an event or a response shape, update `docs/INTEGRATION.md` and run `npm run openapi` in the same commit.

## Things agents must not do

- Add a dependency without saying why in the commit message (prefer the platform: `fetch`, `Intl.Segmenter`, `node:crypto`).
- Put business logic in route handlers or SQL outside `src/db`.
- Trust model output for anything that must be true (quotes, offsets, ids). Verify against stored data.
- Silently swallow errors in workers: either classify them (permanent/transient) or let them fail the job.
