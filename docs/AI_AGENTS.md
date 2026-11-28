# How coding agents were used

This repository was built with **Claude Code** (an agentic coding tool) in one working session, from
the brief to the verified system. This note covers the instructions and rules the agent worked
under, what was delegated, and, most usefully, the concrete mistakes it made and how each one was
caught. The log below is the actual list from this build, not a hypothetical one.

## Roles and instructions

| Who | Did what |
| --- | --- |
| Human | Gave the brief and the goal ("complete everything, including optional parts; test it"). Approved a one-screen design summary (stack, flow, retrieval, grounding, delivery, testing) before any code. Chose the language-model setup for live tests (Claude as default, plus a local gpt-oss model). Owns review of the result. |
| Agent | Researched current package versions and APIs, wrote the design document and plan first, then the code, tests, scripts and docs, in the order of [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), with a commit per task. Ran every check and the live stack, and fixed what failed. |

The rules the agent followed are committed and apply to any future agent as well:

- **[AGENTS.md](../AGENTS.md)**: commands, architecture boundaries (no SQL outside `src/db`, no
  provider SDK outside adapters), the invariants that must never break (chunk offsets, real quotes,
  UTF-16 offsets, error envelope, append-only migrations, owner scoping), testing rules (no network
  in unit tests, real Postgres/Redis in integration tests, never weaken an assertion), the workflow
  (plan → test → implement → verify → commit), and things not to do.
- **[CLAUDE.md](../CLAUDE.md)** imports AGENTS.md and adds Claude-specific habits: check SDK type
  definitions in `node_modules` instead of relying on memory, and work in vertical slices.

The first commit contains the design, the plan and these rules, before any code. That is
deliberate: the agent's later decisions could be checked against something written down.

## What was delegated, and how it was steered

- **Everything was delegated, but with stated done-criteria.** "Done" was never "looks right". It was
  `npm run check` plus the integration suite against real services, and for the slices a live run:
  `docker compose up` plus the smoke test, first with the fake model, then with a real one.
- **Risky logic was specified as invariants before code.** Offsets (`content.slice(start, end) === chunk`)
  and quotes (`quote === document.slice(start, end)`) were written into AGENTS.md and the design, and
  the tests were derived from them. That is why the most dangerous bug in the build was caught (see 1 below).
- **Versions were checked, not remembered.** Before writing code, the agent queried npm for current
  versions and peer dependencies, and read the installed type definitions. TypeScript 7 was "latest"
  but typescript-eslint supports `< 6.1`, so TypeScript is pinned to 6.0. BullMQ 6 made ioredis an
  optional, lazily `require`d peer, so the code passes explicit ioredis instances. Fastify 5.12
  deprecated `requestIdLogLabel`. The Anthropic SDK's citation and fallback types were read from
  `node_modules/@anthropic-ai/sdk` before the adapter was written.
- **Fakes first, real providers last.** Deterministic fakes for the model and the embedder made the
  whole pipeline testable offline. Real providers were added as adapters behind interfaces that were
  already tested, then exercised live.

## Where the agent got things wrong, and how it was caught

Grouped by the safety net that caught them, because that is the useful lesson.

### Caught by tests written from invariants

1. **Off-by-one quote offsets after emoji or math symbols (the most serious one).** The index map used
   to match "normalized" quotes back to the original text had one entry per Unicode *code point*,
   while JavaScript strings index *UTF-16 units*. After any astral character (`𝒪` in the fixture),
   every normalized match was shifted by one character, so the API would have returned slightly wrong
   quotes. A unit test asserting `quote === document.slice(start, end)` on a fixture containing `𝒪`
   failed immediately. Fixed with one map entry per UTF-16 unit.
2. **A rejected question left a dangling message.** When the "one answer in flight" unique index
   rejected a second question, the user's message had already been inserted, so the next message got
   `seq` 4 instead of 3. A repository test caught it. Fix: insert the assistant row (the one that can
   violate the constraint) first, and always call it inside the chat-locking transaction.
3. **A contract was not honoured at its boundary.** `AnswerRequest.history` is documented as "already
   stripped of citation markers", but the pipeline relied on the adapters to strip them. An
   integration assertion written from that comment caught it.
4. **Quote cleaning removed part of the quote.** `"uses 63% less" peak memory` lost its leading
   quotation mark because the code stripped marks at either end on their own. A test with a
   realistic model quote caught it.

### Caught by API-level tests

5. **A 500 on `Content-Type: text/plain` uploads.** The agent assumed only JSON or multipart could reach
   the upload handler, but Fastify parses text bodies by default, so `body.content` was read from a
   string. Now it's a 415 with guidance.

### Caught by the agent's own review before running anything

6. A bulk `INSERT` referenced one parameter only for some rows. Postgres rejects untyped, unreferenced
   parameters, so it was rewritten before it ran.
7. The first regex that neutralizes model-written `[^1]` markers would also have changed `[^a-z]` in a
   code sample. It was narrowed to complete `[^digits]` markers.
8. The first SSE handler contained a nonsensical expression written to reach a Redis client the
   routes didn't have. It was rewritten to use the idle reader connection, with an immediate fallback
   to Postgres for finished answers.

### Caught by tooling

9. **A commit with lint errors.** `npx eslint … | tail` hid ESLint's failing exit status, because a
   pipeline returns the last command's status. The errors were visible in the output, so the agent
   noticed, fixed and amended the unpushed commit. Every later check chain runs with
   `set -o pipefail`.
10. Prettier turned `​`-style escapes inside regex literals into the invisible characters
    themselves. ESLint's `no-irregular-whitespace` caught it; the patterns are now built from escaped strings.

### Caught only by running the real system

11. **gpt-oss sometimes ignored the citation protocol** and wrote `【7】` (its training format) instead
    of `<cite passage="7">quote</cite>`. The verification layer worked as intended: the answer was
    marked `unverified`, so nothing was presented as grounded. But the raw `【7】` leaked into the text.
    No test with the fake model could have shown this. Fixed in the streaming parser (such references
    are dropped and counted) and in the prompt (a concrete example, other formats ruled out). The
    answer evaluation was then re-run.
12. A not-found reply talked about "the provided passages" although the prompt said not to. The
    prompt was reworded with an example sentence.
13. **Quotes padded with headings and whole tables, found only with live Claude.** The first adapter sent
    passages as plain text and let the API split them into sentences. Because our chunks start with
    their heading lines, 27% of quotes in the first Claude evaluation began with
    "## 4 Experimental Setup ### 4.1 Datasets …", and a results table came back as one giant
    "sentence". The quotes were still exact document text (the invariant held), just not good
    evidence. Fix: the adapter now sends custom-content documents built from our own citable units
    (sentences, table rows, code lines; no headings) and maps block ranges back to offsets. The
    evaluation was re-run before and after (VERIFICATION.md).
14. **PDF sentences cut at line breaks.** The test for those citable units failed on a sentence that
    wrapped across two lines. Unicode sentence segmentation treats every line feed as a hard break,
    and PDF text has one at the end of every visual line. Fixed in the shared sentence helper (single
    line feeds are shown to the segmenter as spaces, so offsets don't change). This also improves
    chunk overlap for PDFs.
15. The laptop went to sleep during a `docker compose up --build`: the embedding-model download in the
    image build was cut off and the whole build failed. The download now retries with backoff. (The
    same sleep stretched one integration test past its timeout; it passed on rerun in 1.2 s, and the
    power log confirmed the sleep. It was the environment, not the code.)

### Caught by a review before the first push

16. **CI actions written from memory.** npm packages were looked up before use, but the workflow's
    `actions/checkout` and `actions/setup-node` were written as `@v4` from memory: three major
    versions behind, on GitHub's deprecated Node 20 runtime. A review of the never-run workflow
    before the first push caught it (now v7). The same review then overreached. The agent read
    onnxruntime-node's install script, saw that on linux/x64 it downloads 236 MB of CUDA libraries,
    and added a variable to skip it. An emulated linux/amd64 build showed that the npm in the image
    and in CI (11.19) already blocks dependency install scripts unless `package.json` allows them, so
    that download could not happen. The variable was dropped. `allowScripts` now denies the four
    install scripts explicitly instead (none is needed: native code comes from prebuilt platform
    packages), which records the decision and silences npm's warning.

### Caught by the human using it

17. **Typing in the chat CLI showed nothing.** The terminal client had only ever been run with piped
    input, which is how an agent drives it. In a real terminal, readline switched the terminal to raw
    mode (its own echo off) but had no output stream to draw the keys on, so the prompt looked frozen
    while questions were in fact being read. The user found it while preparing a demo. It was
    reproduced in a pseudo-terminal, fixed by giving readline the output, and covered by a unit test
    with a fake terminal. Re-checking piped input then caught a regression in that first fix: when
    the input ended during an answer, the next prompt threw on the closed readline. The prompt is now
    skipped once input has ended.

### Wrong tests, fixed without weakening them

The agent also wrote tests whose expectations were wrong. AGENTS.md forbids silently weakening
tests, so each was fixed by making the test assert the right thing, with the reason in the commit:

- A Setext-heading test expected a breadcrumb that contradicted the documented "single H1 is the
  document title" rule. The test now uses two H1s, and the rule is unchanged.
- An integration test asserted the *ranking quality* of the deterministic fake embedder, which is a
  hashed bag of words. It now asserts the vector *path*; quality is measured with the real model in
  `npm run eval`.
- A follow-up test expected the fake model to understand a conversation. It now asserts what the
  pipeline is responsible for: the history reaches the model, and retrieval uses the rewritten query.

## What worked, and what I would change

Worked well:

- **Writing invariants down before code.** The two most important bugs (1 and 2) were caught by tests
  that were derived from written invariants, not from the implementation.
- **Live runs as part of "done".** Item 11 is a real production failure mode that only a real model
  could reveal.
- **A small, explicit rules file.** It kept the module boundaries clean over a long session; no SQL
  leaked into routes and no SDK calls leaked outside the adapters.

Would change:

- Run the real model earlier: right after the adapter existed, not after the whole slice.
- Add CI from the first commit, not at the end (the workflow in `.github/workflows/ci.yml` now runs
  typecheck, lint, both test suites and the Docker build), so that item 9 could not have happened at
  all. A retrieval-eval threshold would be the next gate.
- Look up every version, CI actions included, and test a fix with the tool that will run it before
  believing it (item 16).
- Run interactive tools in a real (pseudo-)terminal, not only with piped input (item 17).
- Ask a second agent (or a person) for an adversarial review of each slice. In this session,
  self-review and tests did that job.
