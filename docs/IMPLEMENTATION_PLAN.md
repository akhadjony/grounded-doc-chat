# Implementation plan

Written before coding, then kept up to date. Each task below became one or more commits, so
`git log --reverse --oneline` reads as this plan.

## Principles behind the order

1. **Risk first.** The two things that can make the feature wrong are exact offsets (chunking) and
   trustworthy quotes (verification). Both are pure functions, so they are built early and
   test-first, before any HTTP or queue code exists.
2. **Walking skeleton, then vertical slices.** First something that starts, migrates and answers
   `/health` in Docker Compose. Then two thin end-to-end slices: *upload → ready* and
   *question → streamed grounded answer*. Each slice is runnable and testable when it lands.
3. **Fakes before providers.** A deterministic `FakeChatModel` and `FakeEmbedder` come before
   Claude, OpenAI-compatible and local embeddings. The whole pipeline is testable offline and in CI,
   and the real providers become adapters behind interfaces that already have tests.
4. **Docs as part of the work**, not after it. API changes update the integration spec in the same commit.

## Tasks

| # | Task | Deliverable and done-criteria | Why at this point |
| --- | --- | --- | --- |
| 0 | Design, plan, agent rules | `docs/DESIGN.md`, this file, `AGENTS.md`/`CLAUDE.md` | Decisions are cheaper on paper; the rules file also steers the coding agent from the first commit |
| 1 | Skeleton | `package.json`, strict TS, ESLint, Prettier, Vitest projects (`unit`, `integration`), `src/config.ts`, logger, Dockerfile, `docker-compose.yml` (Postgres+pgvector, Redis, migrate, api, worker), `/health` + `/ready` | Every later task can be run and tested the same way, locally and in Compose |
| 2 | Schema and repositories | `migrations/001_init.sql`, migration runner with advisory lock, repositories for documents, chunks, chats, messages, citations | Fixes the data model that both slices share |
| 3 | Text core (TDD) | `extract`, `normalize`, `structure` (headings), `sentences`, `chunker` + unit tests: offset invariant on every fixture, headings, code fences, overlap, PDF page mapping, astral characters | Highest correctness risk; pure functions, easy to test exhaustively |
| 4 | Slice 1: upload → ready | Embedders (fake, local, OpenAI-compatible), ingestion pipeline with permanent/transient classification, BullMQ worker, upload/status/content/chunks/retry/delete endpoints, integration tests through the real queue | First user-visible value; proves queue, retries and failure reporting |
| 5 | Retrieval | Lexical SQL (OR-ed lexemes, `ts_rank_cd`), vector SQL (exact cosine per document), RRF, small-document fast path, tests on the sample paper | Needed by answering; testable without an LLM |
| 6 | Grounding core (TDD) | Quote verifier (span → exact → normalized → fuzzy), inline `<cite>` stream parser, answer composer (not-found sentinel, markers, dedupe, escaping, statuses) + unit tests incl. tokens split at every position | Second correctness risk; pure functions |
| 7 | LLM adapters | `FakeChatModel`, Claude adapter (native citations, effort, fallbacks, error mapping), OpenAI-compatible adapter (SSE parsing, `<cite>` protocol), query rewrite with fallback; adapter tests against recorded event sequences | Providers plug into a tested core |
| 8 | Slice 2: question → streamed answer | Answer pipeline + worker, Redis Streams event log with coalesced deltas, chat/message endpoints, SSE with replay/resume and heartbeats, `POST /messages/:id/retry`, integration tests over real HTTP | Completes the feature |
| 9 | Hardening | Sweeper (stuck documents and answers), owner scoping + auth seam test, CORS, graceful shutdown, OpenAPI export | Failure modes from the design that the slices don't cover |
| 10 | Verification | Smoke script against the Compose stack, evaluation script (retrieval hit rate/MRR by strategy, answer status accuracy, quote validity), CLI chat client, live runs with Claude and a local model | Evidence that the whole system works, reproducible by reviewers |
| 11 | Documentation | README, INTEGRATION spec, VERIFICATION, AI agent notes, SCALING | Reviewers' entry points |

## How the work was split for the coding agent

- Tasks 0, 3, 6 and the prompt were specified most precisely (invariants, examples, edge cases)
  before any code was written, because mistakes there are silent: a wrong offset or an
  unverified quote still "looks" fine.
- Infrastructure-heavy tasks (1, 2, 4, 8) were done in larger pieces, but always with
  "done means these tests pass against real Postgres/Redis", never "looks right".
- Every task ended with `npm run check` (typecheck, lint, unit tests) and, from task 2 on, the
  integration suite against the Compose services before committing.

See [AI_AGENTS.md](AI_AGENTS.md) for what went wrong along the way and how it was caught.

## If there were more time

In order of expected value: a cross-encoder re-ranker, BM25 instead of `ts_rank_cd`, a bigger
labelled evaluation set wired into CI, OCR for scanned PDFs, PDF coordinate highlighting,
a transactional outbox, metrics and tracing. Each is described in DESIGN.md §12–§15.
