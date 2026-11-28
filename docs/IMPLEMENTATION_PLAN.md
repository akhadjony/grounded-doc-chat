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

## As executed

The plan held. The commit history maps to the tasks one to one; read it with
`git log --reverse --stat`.

| Task | Commit(s) | What changed versus the plan |
| --- | --- | --- |
| 0 | `docs: design, implementation plan and coding-agent rules` | Nothing |
| 1 | `chore: walking skeleton…` | TypeScript pinned to 6.0: typescript-eslint does not support TypeScript 7 yet |
| 2 | `feat(db): schema, migrations and repositories` | A repository test found the dangling-question bug; fixed in the same commit |
| 3 | `feat(ingestion): extraction, normalization and structure-aware chunking` | Added a seeded fuzz test (60 random documents) for the chunk invariants |
| 4 | `feat: upload -> background preparation -> ready` | The image was trimmed to the platform's ONNX binaries (1.11 GB → 793 MB) after the first Docker build |
| 5 | `feat(retrieval): hybrid full-text + vector search…` | Nothing |
| 6 | `feat(answering): quote verification, inline citation parser, answer composer` | Tests found the astral-character offset bug before any code depended on it |
| 7 | `feat(answering): language model adapters…` | Nothing |
| 8 | `feat: question -> streamed, grounded answer` | DTO mappers moved to `src/dto.ts` so SSE `done` events and `GET` share one representation |
| 9 | `feat: recovery of lost and interrupted work, OpenAPI export` | Redelivered answer jobs fail interrupted answers immediately instead of waiting for the sweeper |
| 10 | `test: smoke test, labelled evaluation…`, `fix(answering): handle 【n】…` | Live runs with gpt-oss found an off-protocol citation format; fixed and re-measured |
| 11 | `docs: …` (final commits) | CI workflow added at the end; it should have come with task 1 (see AI_AGENTS.md) |
| 12 | `fix(ingestion): keep sentences…`, `feat(answering): Claude cites our own citable units` | First live Claude run: quotes carried heading lines and whole tables; fixed and re-measured (27% → 0% of quotes with headings) |
| 13 | `ci: …actions v7…`, `build: deny dependency install scripts…` | Review of the never-run CI workflow before the first push: its actions were three majors behind. npm 11.19 blocks dependency install scripts; the four in the tree are now denied explicitly |
| 14 | `fix(cli): show what is typed in the terminal chat` | Found by the user while preparing a demo: the CLI had only been run with piped input. Reproduced in a pseudo-terminal; regression test with a fake terminal |

## If there were more time

In order of expected value: a cross-encoder re-ranker, BM25 instead of `ts_rank_cd`, a bigger
labelled evaluation set wired into CI, OCR for scanned PDFs, PDF coordinate highlighting,
a transactional outbox, metrics and tracing. Each is described in DESIGN.md §12–§15.
