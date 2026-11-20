import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContainer, type Container } from '../../src/container.js';
import { startWorkers, type RunningWorkers } from '../../src/workers.js';
import { createDocument, retryDocument } from '../../src/ingestion/service.js';
import { findDocument, getDocumentContent, type DocumentRow } from '../../src/db/documents.repo.js';
import { listChunks } from '../../src/db/chunks.repo.js';
import { enqueueIngestion } from '../../src/queue/queues.js';
import { FakeEmbedder } from '../../src/retrieval/embeddings/fake.js';
import type { Embedder } from '../../src/retrieval/embeddings/embedder.js';
import { resetState, testConfig, waitFor } from './helpers.js';

const OWNER = 'ingest-user';
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

const container: Container = createContainer(testConfig({ INGESTION_ATTEMPTS: '3' }), 'test');
let workers: RunningWorkers | null = null;

beforeEach(() => resetState(container.pool, container.redis));
afterEach(async () => {
  await workers?.close();
  workers = null;
});
afterAll(() => container.close());

function upload(data: Buffer, filename: string, deps: Container = container) {
  return createDocument(deps, { ownerId: OWNER, data, filename });
}

function settled(id: string, deps: Container = container): Promise<DocumentRow> {
  return waitFor(
    async () => {
      const doc = await findDocument(deps.pool, OWNER, id);
      return doc && (doc.status === 'ready' || doc.status === 'failed') ? doc : null;
    },
    { label: `document ${id} to settle` },
  );
}

/** Fails the first `failures` calls, then behaves like the fake embedder. */
class FlakyEmbedder implements Embedder {
  readonly model = 'fake-hash-v1';
  calls = 0;
  private readonly inner = new FakeEmbedder();
  constructor(private readonly failures: number) {}
  async embedDocuments(texts: string[]) {
    this.calls++;
    if (this.calls <= this.failures) throw new Error('embedding service unavailable');
    return this.inner.embedDocuments(texts);
  }
  embedQuery(text: string) {
    return this.inner.embedQuery(text);
  }
}

describe('ingestion through the queue', () => {
  it('prepares a Markdown document: canonical text, exact chunk offsets, vectors', async () => {
    workers = startWorkers(container);
    const doc = await upload(fixture('sample-paper.md'), 'sample-paper.md');
    expect(doc.title).toBe('Tidal: Adaptive Sparse Attention for Long-Document Question Answering');

    const ready = await settled(doc.id);
    expect(ready).toMatchObject({
      status: 'ready',
      attempts: 1,
      embedding_model: 'fake-hash-v1',
      error_code: null,
    });

    const content = (await getDocumentContent(container.pool, OWNER, doc.id))!.content;
    const chunks = await listChunks(container.pool, doc.id, { limit: 500, offset: 0 });
    expect(chunks.length).toBe(ready.chunk_count);
    for (const chunk of chunks)
      expect(content.slice(chunk.start_offset, chunk.end_offset)).toBe(chunk.content);

    const { rows } = await container.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chunks WHERE document_id = $1 AND embedding IS NOT NULL',
      [doc.id],
    );
    expect(rows[0]!.n).toBe(chunks.length);
  });

  it('prepares a PDF with page spans and page numbers on every chunk', async () => {
    workers = startWorkers(container);
    const doc = await upload(fixture('sample-paper.pdf'), 'paper.pdf');
    const ready = await settled(doc.id);
    expect(ready).toMatchObject({ status: 'ready', media_type: 'application/pdf', page_count: 3 });

    const chunks = await listChunks(container.pool, doc.id, { limit: 100, offset: 0 });
    const limitations = chunks.find((c) => c.content.includes('evaluated only on English'))!;
    expect([limitations.page_start, limitations.page_end]).toEqual([3, 3]);
    expect(limitations.section_path).toEqual(['6 Limitations']);
  });

  it.each([
    ['empty.md', Buffer.from('   \n\n  '), 'EMPTY_DOCUMENT'],
    ['latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x28]), 'INVALID_ENCODING'],
    ['scan.pdf', fixture('scanned.pdf'), 'EMPTY_DOCUMENT'],
    ['broken.pdf', Buffer.from('%PDF-1.7 garbage'), 'PDF_UNREADABLE'],
  ])('fails %s permanently with %s and does not retry', async (filename, data, code) => {
    workers = startWorkers(container);
    const doc = await upload(data, filename);
    const failed = await settled(doc.id);
    expect(failed).toMatchObject({ status: 'failed', error_code: code, error_retryable: false, attempts: 1 });
  });

  it('retries a transient embedding failure with backoff, then succeeds', async () => {
    const embedder = new FlakyEmbedder(1);
    workers = startWorkers(container, { embedder });
    const doc = await upload(fixture('sample-paper.md'), 'paper.md');
    const ready = await settled(doc.id);
    expect(ready).toMatchObject({ status: 'ready', attempts: 2 });
    expect(embedder.calls).toBeGreaterThan(1);
  });

  it('fails as retryable after the last attempt, and a retry recovers the document', async () => {
    workers = startWorkers(container, { embedder: new FlakyEmbedder(Number.POSITIVE_INFINITY) });
    const doc = await upload(fixture('sample-paper.md'), 'paper.md');
    const failed = await settled(doc.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error_code: 'EMBEDDING_FAILED',
      error_retryable: true,
      attempts: 3,
    });

    await workers.close();
    workers = startWorkers(container);
    const requeued = await retryDocument(container, OWNER, doc.id);
    expect(requeued).toMatchObject({ status: 'queued', ingestion_run: 2 });
    expect(await settled(doc.id)).toMatchObject({ status: 'ready', attempts: 1, ingestion_run: 2 });
  });

  it('processes a duplicated job once', async () => {
    const doc = await upload(fixture('sample-paper.md'), 'paper.md');
    await enqueueIngestion(container.queues, { documentId: doc.id, run: 1 }); // same id: ignored
    workers = startWorkers(container);
    const ready = await settled(doc.id);
    expect(ready.attempts).toBe(1);
  });

  it('rejects text longer than the configured limit', async () => {
    const small = createContainer(testConfig({ MAX_DOCUMENT_CHARS: '1000' }), 'test');
    try {
      workers = startWorkers(small);
      const doc = await upload(fixture('sample-paper.md'), 'paper.md', small);
      const failed = await settled(doc.id, small);
      expect(failed).toMatchObject({ status: 'failed', error_code: 'DOCUMENT_TOO_LARGE' });
    } finally {
      await workers?.close();
      workers = null;
      await small.close();
    }
  });

  it('can index without vectors when embeddings are disabled', async () => {
    workers = startWorkers(container, { embedder: null });
    const doc = await upload(fixture('sample-paper.md'), 'paper.md');
    expect(await settled(doc.id)).toMatchObject({ status: 'ready', embedding_model: null });
  });
});
