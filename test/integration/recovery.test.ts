import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContainer, type Container } from '../../src/container.js';
import { startWorkers, type RunningWorkers } from '../../src/workers.js';
import { withTransaction } from '../../src/db/pool.js';
import { findDocument, insertDocument } from '../../src/db/documents.repo.js';
import { createChat } from '../../src/db/chats.repo.js';
import { claimMessageForGeneration, findMessage, insertExchange } from '../../src/db/messages.repo.js';
import { createDocument } from '../../src/ingestion/service.js';
import { ingestDocument } from '../../src/ingestion/pipeline.js';
import { enqueueIngestion } from '../../src/queue/queues.js';
import { FakeEmbedder } from '../../src/retrieval/embeddings/fake.js';
import { FakeChatModel } from '../../src/answering/llm/fake.js';
import { generateAnswer } from '../../src/answering/pipeline.js';
import { answerStreamKey } from '../../src/answering/events.js';
import { sweep } from '../../src/maintenance/sweeper.js';
import { resetState, testConfig, waitFor } from './helpers.js';

const OWNER = 'local-user';
const container: Container = createContainer(
  testConfig({
    SWEEPER_QUEUED_AFTER_MS: '1000',
    SWEEPER_PROCESSING_AFTER_MS: '1000',
    SWEEPER_ANSWER_AFTER_MS: '1000',
  }),
  'test',
);
const deps = { ...container };
let workers: RunningWorkers | null = null;

beforeEach(() => resetState(container.pool, container.redis));
afterEach(async () => {
  await workers?.close();
  workers = null;
});
afterAll(() => container.close());

const backdate = (table: 'documents' | 'messages', id: string) =>
  container.pool.query(
    table === 'documents'
      ? `UPDATE documents SET updated_at = now() - interval '1 hour' WHERE id = $1`
      : `UPDATE messages SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour' WHERE id = $1`,
    [id],
  );

async function readyDocument(): Promise<string> {
  const doc = await createDocument(container, {
    ownerId: OWNER,
    data: Buffer.from(
      '# Paper\n\nTidal was trained on eight GPUs for thirty six hours using AdamW.\n\nMore text here.',
    ),
    filename: 'paper.md',
  });
  await ingestDocument(
    {
      pool: container.pool,
      embedder: new FakeEmbedder(),
      config: container.config,
      logger: container.logger,
    },
    { documentId: doc.id, run: 1 },
  );
  return doc.id;
}

async function pendingAnswer(documentId: string) {
  const chat = await createChat(container.pool, { ownerId: OWNER, documentId, title: null });
  return withTransaction(container.pool, (tx) => insertExchange(tx, chat.id, 'How long was Tidal trained?'));
}

describe('recovery of lost and interrupted work', () => {
  it('re-enqueues a document whose ingestion job was lost, then it gets processed', async () => {
    const doc = await withTransaction(container.pool, (tx) =>
      insertDocument(
        tx,
        {
          ownerId: OWNER,
          title: 'Lost',
          filename: 'lost.md',
          mediaType: 'text/markdown',
          sizeBytes: 9,
          sha256: 'x',
        },
        Buffer.from('# Lost\n\nHello world, this is text.'),
      ),
    ); // inserted but never enqueued, as if Redis was down at upload time
    await backdate('documents', doc.id);

    expect(await sweep(deps)).toMatchObject({ requeuedDocuments: 1 });
    expect(await sweep(deps)).toMatchObject({ requeuedDocuments: 0 }); // the job now exists: no duplicate

    workers = startWorkers(container, { sweeper: false });
    await waitFor(async () => (await findDocument(container.pool, OWNER, doc.id))?.status === 'ready');
  });

  it('leaves documents with a live job alone', async () => {
    const doc = await createDocument(container, {
      ownerId: OWNER,
      data: Buffer.from('# A\n\nText.'),
      filename: 'a.md',
    });
    await enqueueIngestion(container.queues, { documentId: doc.id, run: 1 });
    await backdate('documents', doc.id);
    expect(await sweep(deps)).toMatchObject({ requeuedDocuments: 0, failedDocuments: 0 });
  });

  it('fails an answer whose job is gone and tells clients waiting on the stream', async () => {
    const { assistant } = await pendingAnswer(await readyDocument()); // never enqueued
    await backdate('messages', assistant.id);

    expect(await sweep(deps)).toMatchObject({ failedAnswers: 1 });
    expect(await findMessage(container.pool, OWNER, assistant.id)).toMatchObject({
      status: 'failed',
      error_code: 'GENERATION_INTERRUPTED',
      error_retryable: true,
    });
    const entries = await container.redis.xrange(answerStreamKey(assistant.id, 1), '-', '+');
    expect(entries.map(([, fields]) => fields[1])).toEqual(['error']);
  });

  it('fails an answer interrupted mid-stream when its job is redelivered', async () => {
    const { assistant } = await pendingAnswer(await readyDocument());
    await claimMessageForGeneration(container.pool, assistant.id, 1); // a worker started, then died

    const outcome = await generateAnswer(
      { ...container, chatModel: new FakeChatModel(), embedder: new FakeEmbedder() },
      { messageId: assistant.id, generation: 1 },
    );
    expect(outcome).toBe('failed');
    expect(await findMessage(container.pool, OWNER, assistant.id)).toMatchObject({
      status: 'failed',
      error_code: 'GENERATION_INTERRUPTED',
    });
  });

  it('runs a normal answer to completion when called directly', async () => {
    const { assistant } = await pendingAnswer(await readyDocument());
    const outcome = await generateAnswer(
      { ...container, chatModel: new FakeChatModel(), embedder: new FakeEmbedder() },
      { messageId: assistant.id, generation: 1 },
    );
    expect(outcome).toBe('complete');
    // Replaying the same job is a no-op.
    expect(
      await generateAnswer(
        { ...container, chatModel: new FakeChatModel(), embedder: new FakeEmbedder() },
        { messageId: assistant.id, generation: 1 },
      ),
    ).toBe('skipped');
  });
});
