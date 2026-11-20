@AGENTS.md

## Claude Code specifics

- Keep the task list current and verify with the commands in AGENTS.md before saying something works.
- When a change touches the Anthropic adapter (`src/answering/llm/anthropic.ts`), check the SDK's
  type definitions in `node_modules/@anthropic-ai/sdk` instead of relying on memory. The API surface
  (citations, effort, fallbacks) changes between SDK versions.
- Prefer one vertical slice at a time (schema → repository → pipeline → API → test) over wide
  half-finished changes.
