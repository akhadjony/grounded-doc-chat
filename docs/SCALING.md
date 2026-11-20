# Bonus: answering questions across a corpus of a million documents

Written, not built. This describes what would change if the question is asked across a corpus of
about one million documents instead of one. The quote-verification core, the canonical-text
offsets, the event-log streaming and the queue-based ingestion stay the same. Retrieval and
storage change most.

## 1. First, which million?

Two very different products hide behind "a million documents":

| Shape | Example | Consequence |
| --- | --- | --- |
| Many private libraries | 50,000 researchers × ~20 papers each | Every question is scoped to one workspace (≤ 10k documents). Partition the index by workspace and the per-query search space stays small, close to today's design |
| One shared corpus | arXiv-scale public library | A global index of tens of millions of chunks, sharded, with filters (field, year, venue) and access control applied inside the search |

A real product probably needs both: private workspaces plus a shared public corpus. The design below supports
both with one index layout (§4: a tenant key with a "public" tenant).

## 2. Sizing (back of the envelope)

| Quantity | Estimate |
| --- | --- |
| Documents | 1,000,000 papers, ~40,000 characters of text each |
| Chunks (~1,100 chars with overlap) | ~40 per document, so **~40 million chunks** |
| Raw text | ~45 GB |
| Vectors, 384 dims × float32 | ~60 GB (~30 GB as float16, ~2 GB binary-quantized for a first pass) |
| HNSW graph overhead | another ~1–1.5× the vector size, mostly in RAM |
| Embedding the corpus once | bge-small on CPU: ~50 chunks/s per core, so 800k core-seconds (~220 core-hours). On one GPU: ~5–10k chunks/s, about 1–2 hours |

This no longer fits "one Postgres with an exact scan", and the embedding work no longer belongs in
the worker process.

## 3. What changes

### 3.1 Retrieval becomes multi-stage

Today: lexical + exact vector scan over one document's chunks → RRF → 8 passages.

At corpus scale:

1. **Query understanding.** Rewrite follow-ups (as today), extract filters ("papers since 2023 on
   retrieval"), and split multi-part questions into sub-queries.
2. **Candidate generation, ~200 chunks.** Hybrid search in a sharded search engine: BM25 with
   corpus-wide statistics (real IDF, which Postgres `ts_rank` lacks) plus approximate nearest
   neighbours (HNSW), with **tenant and metadata filters applied inside the ANN search**.
3. **Re-ranking, ~200 to ~20.** A cross-encoder (e.g. a bge-reranker class model on GPU) scores
   question–passage pairs. This is the largest quality gain per millisecond at this scale, because
   first-stage rankers make many near-miss errors over 40M chunks.
4. **Diversification.** Maximal marginal relevance, and a cap on passages per document, so one long
   paper can't crowd out the others.
5. **Two-level retrieval for "which papers…" questions.** A document-level index (title, abstract,
   LLM-written summary embedding) finds candidate documents first; chunk retrieval then runs inside
   them. Fact questions skip this stage; survey questions need it.

### 3.2 The index moves out of Postgres

| Option | For | Against |
| --- | --- | --- |
| Postgres + pgvector at scale (HNSW, `halfvec`, iterative index scans for filters, partitions per tenant) | One system, transactional, simple operations | 40M+ vectors means very large RAM per node, slow index builds and write amplification; sharding is manual |
| Dedicated vector DB (Qdrant, Milvus, Weaviate) + separate BM25 | Excellent ANN with filtering and quantization | Two engines to keep consistent; hybrid fusion is custom |
| **Search engine with native hybrid ranking (Vespa or OpenSearch)** | BM25 + ANN + filters + multi-phase ranking in one sharded system | A new system to operate; eventual consistency with Postgres |

**Recommendation:** keep Postgres as the system of record (documents, canonical text, chats,
citations, permissions) and move retrieval to a sharded hybrid search engine (Vespa if multi-phase
ranking matters most, OpenSearch if the team already runs it). The index is fed asynchronously from
Postgres through a transactional outbox (or CDC). A document gets a second state, `indexed`, so
"ready to chat" and "searchable in the corpus" are reported separately.

### 3.3 Ingestion becomes a pipeline service

- **Object storage** (S3) for originals instead of `bytea`; the row keeps the key.
- **Deduplicate by `sha256`** before any expensive work. Popular papers are uploaded by many users;
  chunks and vectors are computed once and shared, while ownership and permissions stay per user.
- **A GPU embedding service** (Text Embeddings Inference, Triton) with request batching, instead of
  in-process ONNX. Workers call it over HTTP; the `Embedder` interface already isolates this.
- **Backpressure and priorities.** Interactive uploads (a user waiting) in a high-priority queue,
  bulk imports in a low-priority one. At very high throughput, Kafka with partitions replaces
  BullMQ for the fan-out; job idempotency stays as it is today (run ids, deterministic job ids).
- **Re-embedding without downtime.** Chunks already record their `embedding_model`. A model change
  builds a new index version in the background and flips an alias (blue/green), instead of mixing
  vector spaces.
- **Better parsing** pays off at this scale: layout-aware PDF parsing (GROBID-style section and
  reference extraction), OCR for scanned papers, table extraction.

### 3.4 Answers and citations across documents

- Passages carry `(documentId, chunkId, offsets)`. Citations add `documentId` and `documentTitle`;
  verification is unchanged (each quote is checked against its own document's canonical text).
- The context budget becomes the constraint: ~20 re-ranked passages × ~300 tokens ≈ 6k tokens.
  Prompt caching helps less (every question has different passages); cost is controlled by the
  passage count and the model choice per question type.
- The answer says which documents it relies on, and "not found" means "not found in the corpus
  you searched", with the filters stated.

### 3.5 Access control is a retrieval concern

At this scale permissions cannot be checked after retrieval: post-filtering a top-200 list can
leave nothing, and leaks the existence of documents through counts and timings. Every chunk in the
index carries its tenant (and, if needed, a visibility list); every query includes the caller's
tenants as a filter evaluated inside the ANN and BM25 search. Permission changes update index
metadata (partial updates), not vectors.

## 4. Data layout sketch

```text
Postgres (system of record)
  documents(id, sha256, storage_key, canonical_text_key, status, indexed_at, ...)
  document_access(document_id, tenant_id, granted_by, ...)       -- many tenants can share a document
  chats / messages / citations(document_id, chunk_id, offsets)   -- as today, plus document_id
  outbox(id, aggregate, event, payload, created_at)              -- feeds the indexer

Search engine (derived, rebuildable)
  chunk: id, document_id, tenant_ids[], year, venue, section_path, text, vector, embedding_model
  document: id, tenant_ids[], title, abstract, summary_vector, year, venue
  Sharded by document_id; filtered by tenant_ids at query time.
```

## 5. Performance budget for one corpus question

| Stage | p95 target |
| --- | --- |
| Rewrite and filter extraction (small model) | 300–800 ms (skipped for first questions) |
| Hybrid candidate retrieval, 200 chunks | < 80 ms |
| Cross-encoder re-ranking of 200 pairs on GPU | < 150 ms |
| Time to first token of the answer | 1–2 s |
| Full answer | a few seconds, streamed as today |

## 6. What stays exactly as it is

- Canonical text with UTF-16 offsets, and the invariant `quote === text.slice(start, end)`.
- Quote verification and dropping unverifiable quotes; `not_found` and `unverified` statuses.
- Answer generation in workers, with a resumable per-answer event log behind SSE.
- Idempotent, deterministic job ids and a sweeper for lost work.
- An evaluation set and metrics, extended with corpus questions (multi-document answers,
  "which papers…" questions) and online signals: citation clicks, the not-found rate, the
  dropped-quote rate and latency per stage.
