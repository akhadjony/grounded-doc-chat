# Frontend integration spec

Everything a frontend needs to build "chat with a document" against this API. The machine-readable
version is [openapi.json](openapi.json), also served with a UI at `GET /docs`. Design reasoning is in
[DESIGN.md](DESIGN.md).

- Base URL (local): `http://localhost:3000`. All product endpoints are under `/v1`.
- JSON bodies, camelCase fields, ISO-8601 UTC timestamps, UUID ids.
- Authentication: none yet (single user). The production plan is a session cookie, which also
  works with `EventSource` (see DESIGN.md §11). Requests made with `AUTH_MODE=header` need `X-User-Id`.
- Every response carries `x-request-id`. Send your own to correlate logs.

## The flow at a glance

```mermaid
sequenceDiagram
  participant UI
  participant API
  UI->>API: POST /v1/documents (file)
  API-->>UI: 202 {id, status: "queued"}
  loop until ready or failed (honour Retry-After)
    UI->>API: GET /v1/documents/{id}
    API-->>UI: {status: "processing"} ... {status: "ready"}
  end
  UI->>API: POST /v1/documents/{id}/chats
  API-->>UI: 201 {id: chatId}
  UI->>API: POST /v1/chats/{chatId}/messages {content}
  API-->>UI: 202 {userMessage, assistantMessage, streamUrl}
  UI->>API: GET streamUrl (EventSource)
  API-->>UI: status, delta, citation, ... done {message}
  UI->>API: GET /v1/documents/{id}/content (to highlight quotes)
```

## Types

```ts
type DocumentStatus = 'queued' | 'processing' | 'ready' | 'failed';

interface Document {
  id: string;
  title: string;
  filename: string | null;
  mediaType: 'text/markdown' | 'text/plain' | 'application/pdf';
  sizeBytes: number;
  sha256: string;
  status: DocumentStatus;
  error: { code: string; message: string; retryable: boolean } | null; // only when failed
  attempts: number;                    // processing attempts of the current run
  stats: { characters: number; pages: number | null; chunks: number } | null; // only when ready
  embeddingModel: string | null;
  createdAt: string;
  updatedAt: string;
  readyAt: string | null;
}

interface Chat {
  id: string;
  documentId: string;
  title: string | null;                // set from the first question
  createdAt: string;
  updatedAt: string;
}

interface Citation {
  marker: number;                      // appears in the answer text as [^marker]
  quote: string;                       // exact document text === content.slice(start, end)
  start: number;                       // UTF-16 offsets into GET /v1/documents/{id}/content .text
  end: number;
  chunkId: string | null;
  section: string[];                   // heading breadcrumb, e.g. ["4 Experimental Setup", "4.1 Datasets"]
  pageStart: number | null;            // PDFs only
  pageEnd: number | null;
  matchType: 'exact' | 'normalized' | 'fuzzy';
}

interface Message {
  id: string;
  chatId: string;
  role: 'user' | 'assistant';
  status: 'pending' | 'streaming' | 'complete' | 'failed'; // user messages are always 'complete'
  content: string;                     // Markdown; answers contain [^n] markers
  answerStatus: 'answered' | 'not_found' | 'unverified' | null;
  citations: Citation[];
  error: { code: string; message: string; retryable: boolean } | null;
  meta: {                              // complete answers only
    provider: string | null;
    model: string | null;
    retrievalQuery: string | null;     // search query used; follow-ups are rewritten
    droppedQuotes: number;             // quotes the model produced that could not be verified
    usage: { inputTokens: number; outputTokens: number } | null;
  } | null;
  createdAt: string;
  completedAt: string | null;
}

interface ApiError {
  error: { code: string; message: string; details?: unknown };
}
```

## Endpoints

### Documents

| Method | Path | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| POST | `/v1/documents` | multipart `file` (+ optional `title`) **or** JSON `{content, title?, mediaType?, filename?}` | `202 Document`, `Location` | `.md`, `.txt`, `.pdf`; ≤ 20 MB |
| GET | `/v1/documents?limit=20&cursor=` | | `200 {items: Document[], nextCursor}` | newest first |
| GET | `/v1/documents/{id}` | | `200 Document` | `Retry-After: 1` while queued/processing |
| GET | `/v1/documents/{id}/content` | | `200 {documentId, text, pages}` | `409` until ready |
| GET | `/v1/documents/{id}/chunks?limit=&offset=` | | `200 {items}` | inspection/debugging |
| POST | `/v1/documents/{id}/retry` | | `202 Document` | only when `failed` |
| DELETE | `/v1/documents/{id}` | | `204` | deletes chats and messages too |

`pages` (PDF only) is `[{page, start, end}]`: the character range of each page in `text`.

### Chats and messages

| Method | Path | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| POST | `/v1/documents/{id}/chats` | optional `{title}` | `201 Chat`, `Location` | allowed before the document is ready |
| GET | `/v1/documents/{id}/chats` | | `200 {items: Chat[]}` | newest first |
| GET | `/v1/chats/{chatId}` | | `200 Chat & {messages: Message[]}` | full history with citations |
| POST | `/v1/chats/{chatId}/messages` | `{content}` | `202 {userMessage, assistantMessage, streamUrl}`, `Location` | one answer at a time per chat |
| GET | `/v1/messages/{id}` | | `200 Message` | polling; `Retry-After: 1` while pending/streaming |
| GET | `/v1/messages/{id}/stream` | | `200 text/event-stream` | see below |
| POST | `/v1/messages/{id}/retry` | | `202 {assistantMessage, streamUrl}` | latest failed answer only |

## Receiving the answer: Server-Sent Events

Open `streamUrl` with `EventSource` right after `POST …/messages`. Events:

| `event` | `data` | What to do |
| --- | --- | --- |
| `status` | `{"phase": "retrieving"}` then `{"phase": "generating", "passages": 8}` | Show progress ("Searching the paper…", "Writing…") |
| `delta` | `{"text": "LongQA-Bench contains 12,400 questions"}` | Append to the answer. Text is Markdown and may contain `[^n]` |
| `citation` | `Citation` | Store by `marker`. Sent right before the delta that contains `[^marker]` |
| `done` | `{"message": Message}` | Final, persisted answer. **Replace** your streamed state with it, close the stream |
| `error` | `{"code", "message", "retryable"}` | Generation failed. Discard partial text, show the message, offer retry if `retryable` |

Every event has an `id`. Notes:

- **Reconnection is lossless.** `EventSource` reconnects by itself and sends `Last-Event-ID`; the server
  resumes after that event. If you reconnect manually (e.g. `fetch` streaming), send the header yourself.
- **Late subscribers get a replay.** Opening the stream after the answer finished replays all events
  (for an hour). After that the server sends a single `done` (or `error`) built from the database.
- The connection stays open until `done` or `error`. The server sends a comment heartbeat every 15 s.
- Closing the tab doesn't cancel the answer. It completes and is stored; `GET /v1/chats/{chatId}` shows it.
- No streaming? Poll `GET /v1/messages/{id}` every second until `status` is `complete` or `failed`.

```ts
function streamAnswer(streamUrl: string, handlers: {
  onText: (text: string) => void;
  onCitation: (c: Citation) => void;
  onDone: (m: Message) => void;
  onError: (e: { code: string; message: string; retryable: boolean }) => void;
  onStatus?: (s: { phase: string; passages?: number }) => void;
}): () => void {
  const source = new EventSource(streamUrl, { withCredentials: true });
  source.addEventListener('status', (e) => handlers.onStatus?.(JSON.parse(e.data)));
  source.addEventListener('delta', (e) => handlers.onText(JSON.parse(e.data).text));
  source.addEventListener('citation', (e) => handlers.onCitation(JSON.parse(e.data)));
  source.addEventListener('done', (e) => { handlers.onDone(JSON.parse(e.data).message); source.close(); });
  // 'error' is both our event and EventSource's connection-error event: only ours has data.
  source.addEventListener('error', (e) => {
    const data = (e as MessageEvent).data;
    if (data) { handlers.onError(JSON.parse(data)); source.close(); }
    // otherwise: network blip; EventSource reconnects with Last-Event-ID automatically
  });
  return () => source.close();
}
```

## Rendering answers and citations

- `content` is Markdown. Replace each `[^n]` with a citation chip linked to `citations.find(c => c.marker === n)`.
  The same marker can appear more than once (the same quote supports two sentences).
  Markers only ever mean citations: text written by the model that looks like `[^n]` is escaped by the server.
- Show `quote` on hover/click, with `section.join(' › ')` and `p. {pageStart}` when present.
- To highlight the quote in the document view, fetch `GET /v1/documents/{id}/content` once and use
  `text.slice(start, end)`. Offsets are **UTF-16 code units**, so JavaScript string indices work directly.
  `quote === text.slice(start, end)` always holds.
- `answerStatus`:
  - `answered`: normal answer with at least one verified citation.
  - `not_found`: the document does not answer the question. `content` explains what is missing. Render it
    as an informational notice, not as an error.
  - `unverified`: the model answered but none of its quotes could be verified. Show it with a clear
    warning ("Could not verify this answer against the document").

## Errors

All errors use `{ "error": { "code", "message", "details"? } }`. Branch on `code`, not on `message`.

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Malformed body, query or id. `details` lists the fields |
| 400 | `EMPTY_DOCUMENT` | JSON upload with empty `content` |
| 401 | `UNAUTHENTICATED` | Only with `AUTH_MODE=header` |
| 404 | `DOCUMENT_NOT_FOUND`, `CHAT_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `ROUTE_NOT_FOUND` | Missing **or not yours** |
| 409 | `DOCUMENT_NOT_READY` | Asking (or reading content) before the document is ready. `details.documentStatus` |
| 409 | `DOCUMENT_FAILED` | The document failed processing |
| 409 | `DOCUMENT_NOT_FAILED` | Retry on a document that hasn't failed |
| 409 | `ANSWER_IN_PROGRESS` | A question while the chat's previous answer is still running |
| 409 | `MESSAGE_NOT_RETRYABLE` | Retry on an answer that isn't the latest failed one |
| 413 | `PAYLOAD_TOO_LARGE` | Upload over the limit |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Not Markdown, text or PDF |
| 503 | `QUEUE_UNAVAILABLE` | The answer could not be scheduled; the message is already marked failed and retryable |

Document processing errors (`document.error.code`): `UNSUPPORTED_FORMAT`, `INVALID_ENCODING`,
`EMPTY_DOCUMENT` (also scanned PDFs without text), `DOCUMENT_TOO_LARGE`, `PDF_ENCRYPTED`,
`PDF_UNREADABLE` (all `retryable: false`), and `EMBEDDING_FAILED`, `INGESTION_FAILED` (`retryable: true`).

Answer errors (`error` event and `message.error.code`): `LLM_RATE_LIMITED`, `LLM_UNAVAILABLE`,
`GENERATION_TIMEOUT`, `GENERATION_INTERRUPTED`, `EMPTY_ANSWER`, `INTERNAL` (`retryable: true`),
and `LLM_AUTH`, `LLM_BAD_REQUEST`, `LLM_REFUSED`, `DOCUMENT_UNAVAILABLE` (`retryable: false`).

## Example: from upload to answer with curl

```bash
# 1. Upload (multipart). Returns 202 with the document id.
DOC=$(curl -s -F file=@test/fixtures/sample-paper.md http://localhost:3000/v1/documents | jq -r .id)

# 2. Poll until ready.
curl -s http://localhost:3000/v1/documents/$DOC | jq '{status, stats, error}'
# {"status": "ready", "stats": {"characters": 7750, "pages": null, "chunks": 17}, "error": null}

# 3. Start a chat and ask.
CHAT=$(curl -s -X POST http://localhost:3000/v1/documents/$DOC/chats | jq -r .id)
STREAM=$(curl -s -X POST http://localhost:3000/v1/chats/$CHAT/messages \
  -H 'content-type: application/json' \
  -d '{"content": "How many questions does LongQA-Bench contain?"}' | jq -r .streamUrl)

# 4. Stream the answer.
curl -N http://localhost:3000$STREAM
```

A real stream from the local gpt-oss model (ids, offsets and text unedited; long ids shortened):

```text
retry: 2000

id: 1795158736620-0
event: status
data: {"phase":"retrieving"}

id: 1795158736634-0
event: status
data: {"phase":"generating","passages":8}

id: 1795158737978-0
event: delta
data: {"text":"LongQA‑Bench contains **"}

id: 1795158738030-0
event: delta
data: {"text":"12,400"}

id: 1795158738085-0
event: delta
data: {"text":" questions** over"}

id: 1795158738156-0
event: delta
data: {"text":" 3,100 documents"}

id: 1795158738226-0
event: delta
data: {"text":"."}

id: 1795158738784-0
event: citation
data: {"marker":1,"quote":"LongQA-Bench contains 12,400 questions over 3,100 documents with an average length of 41,000 tokens.","start":4281,"end":4381,"chunkId":"2dd367ed-…","section":["4 Experimental Setup","4.1 Datasets"],"pageStart":null,"pageEnd":null,"matchType":"normalized"}

id: 1795158738806-0
event: delta
data: {"text":"[^1]"}

id: 1795158738806-1
event: done
data: {"message":{"id":"e77b9f8d-…","status":"complete","answerStatus":"answered","content":"LongQA‑Bench contains **12,400 questions** over 3,100 documents.[^1]","citations":[{"marker":1,…}],"meta":{"provider":"openai","model":"gpt-oss:latest",…},…}}
```

`matchType` is `normalized` here because the model typed a non-breaking hyphen ("LongQA‑Bench") in
its quote; the server matched it to the document and returned the document's own text and offsets.

A follow-up in the same chat (`POST /v1/chats/$CHAT/messages {"content": "And how many documents?"}`) is
answered with the conversation as context; `meta.retrievalQuery` shows the standalone query that was used.

A question the document doesn't answer finishes with `answerStatus: "not_found"`:

```json
{ "status": "complete", "answerStatus": "not_found", "citations": [],
  "content": "The document does not report who the CEO of Nvidia is; it covers the Tidal attention mechanism and its evaluation on LongQA‑Bench." }
```

Reference clients in this repository: `scripts/lib/client.ts` (upload, polling, SSE parsing),
`scripts/chat-cli.ts` (interactive terminal chat) and `test/integration/sse.ts` (minimal SSE reader).
