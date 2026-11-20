import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createContainer, type Container } from '../../src/container.js';
import { isPgError, PgErrorCode, withTransaction } from '../../src/db/pool.js';
import * as documents from '../../src/db/documents.repo.js';
import * as chunks from '../../src/db/chunks.repo.js';
import * as chats from '../../src/db/chats.repo.js';
import * as messages from '../../src/db/messages.repo.js';
import { resetState, testConfig } from './helpers.js';

const OWNER = 'user-a';
const OTHER = 'user-b';

const container: Container = createContainer(testConfig(), 'test');
const { pool } = container;

afterAll(() => container.close());
beforeEach(() => resetState(pool, container.redis));

function newDocument(title = 'Paper', ownerId = OWNER) {
  return withTransaction(pool, (tx) =>
    documents.insertDocument(
      tx,
      { ownerId, title, filename: 'paper.md', mediaType: 'text/markdown', sizeBytes: 5, sha256: 'abc' },
      Buffer.from('hello'),
    ),
  );
}

describe('documents repository', () => {
  it('stores the document with its source and scopes reads by owner', async () => {
    const doc = await newDocument();
    expect(doc).toMatchObject({ status: 'queued', attempts: 0, ingestion_run: 1, owner_id: OWNER });
    expect(await documents.findDocument(pool, OWNER, doc.id)).not.toBeNull();
    expect(await documents.findDocument(pool, OTHER, doc.id)).toBeNull();
    expect((await documents.getDocumentSource(pool, doc.id))?.toString()).toBe('hello');
  });

  it('paginates newest first with an opaque cursor', async () => {
    const created = [];
    for (const title of ['a', 'b', 'c']) created.push(await newDocument(title));
    await newDocument('other owner', OTHER);

    const first = await documents.listDocuments(pool, OWNER, { limit: 2 });
    expect(first.items.map((d) => d.title)).toEqual(['c', 'b']);
    expect(first.nextCursor).toBeTypeOf('string');

    const second = await documents.listDocuments(pool, OWNER, { limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((d) => d.title)).toEqual(['a']);
    expect(second.nextCursor).toBeNull();

    await expect(documents.listDocuments(pool, OWNER, { limit: 2, cursor: 'garbage' })).rejects.toMatchObject(
      {
        code: 'VALIDATION_ERROR',
      },
    );
  });

  it('moves through the ingestion state machine only for the current run', async () => {
    const doc = await newDocument();
    expect(await documents.claimDocumentForProcessing(pool, doc.id, 2)).toBeNull();

    const claimed = await documents.claimDocumentForProcessing(pool, doc.id, 1);
    expect(claimed).toMatchObject({ status: 'processing', attempts: 1 });

    const ok = await documents.markDocumentReady(pool, doc.id, 1, {
      content: 'Hello world',
      pages: [{ page: 1, start: 0, end: 11 }],
      chunkCount: 1,
      embeddingModel: 'fake',
    });
    expect(ok).toBe(true);
    expect(await documents.findDocument(pool, OWNER, doc.id)).toMatchObject({
      status: 'ready',
      char_count: 11,
      page_count: 1,
    });
    expect(await documents.getDocumentContent(pool, OWNER, doc.id)).toEqual({
      content: 'Hello world',
      pages: [{ page: 1, start: 0, end: 11 }],
    });
    // A late duplicate job cannot flip a ready document back.
    expect(await documents.claimDocumentForProcessing(pool, doc.id, 1)).toBeNull();
  });

  it('requeues only failed documents, with a new run', async () => {
    const doc = await newDocument();
    expect(await documents.requeueFailedDocument(pool, OWNER, doc.id)).toBeNull();
    await documents.claimDocumentForProcessing(pool, doc.id, 1);
    await documents.markDocumentFailed(pool, doc.id, 1, {
      code: 'EMPTY_DOCUMENT',
      message: 'x',
      retryable: false,
    });

    const requeued = await documents.requeueFailedDocument(pool, OWNER, doc.id);
    expect(requeued).toMatchObject({ status: 'queued', ingestion_run: 2, attempts: 0, error_code: null });
  });
});

describe('chunks repository', () => {
  it('replaces chunks and stores optional embeddings', async () => {
    const doc = await newDocument();
    const base = { sectionPath: ['1 Intro'], pageStart: null, pageEnd: null, tokenEstimate: 2 };
    await chunks.replaceChunks(
      pool,
      doc.id,
      [
        { ...base, ordinal: 0, content: 'Hello', startOffset: 0, endOffset: 5, embedding: [1, 0, 0] },
        { ...base, ordinal: 1, content: 'world', startOffset: 6, endOffset: 11, embedding: null },
      ],
      'fake',
    );
    const rows = await chunks.listChunks(pool, doc.id, { limit: 10, offset: 0 });
    expect(rows.map((r) => [r.ordinal, r.content, r.section_title])).toEqual([
      [0, 'Hello', '1 Intro'],
      [1, 'world', '1 Intro'],
    ]);
    const { rows: models } = await pool.query<{ embedding_model: string | null }>(
      'SELECT embedding_model FROM chunks WHERE document_id = $1 ORDER BY ordinal',
      [doc.id],
    );
    expect(models.map((m) => m.embedding_model)).toEqual(['fake', null]);

    await chunks.replaceChunks(
      pool,
      doc.id,
      [{ ...base, ordinal: 0, content: 'x', startOffset: 0, endOffset: 1, embedding: null }],
      null,
    );
    expect(await chunks.listChunks(pool, doc.id, { limit: 10, offset: 0 })).toHaveLength(1);
  });

  it('rejects impossible offsets at the database level', async () => {
    const doc = await newDocument();
    await expect(
      chunks.replaceChunks(
        pool,
        doc.id,
        [
          {
            ordinal: 0,
            content: 'x',
            startOffset: 5,
            endOffset: 5,
            sectionPath: [],
            pageStart: null,
            pageEnd: null,
            tokenEstimate: 1,
            embedding: null,
          },
        ],
        null,
      ),
    ).rejects.toThrow(/chunks_offsets_valid/);
  });
});

describe('chats and messages repositories', () => {
  it('allocates sequence numbers and allows one answer in flight per chat', async () => {
    const doc = await newDocument();
    const chat = await chats.createChat(pool, { ownerId: OWNER, documentId: doc.id, title: null });

    // Same shape as production: lock the chat row, then insert the exchange, in one transaction.
    const ask = (question: string) =>
      withTransaction(pool, async (tx) => {
        await chats.lockChat(tx, OWNER, chat.id);
        return messages.insertExchange(tx, chat.id, question);
      });

    const first = await ask('What is this?');
    expect([first.user.seq, first.assistant.seq]).toEqual([1, 2]);
    expect(first.assistant).toMatchObject({ role: 'assistant', status: 'pending', generation: 1 });

    let error: unknown;
    try {
      await ask('Second question');
    } catch (e) {
      error = e;
    }
    expect(isPgError(error, PgErrorCode.uniqueViolation, 'messages_one_answer_in_flight')).toBe(true);
    // The rejected question left nothing behind, even when called outside a transaction.
    await expect(messages.insertExchange(pool, chat.id, 'Again')).rejects.toThrow();
    expect(await messages.listMessages(pool, chat.id)).toHaveLength(2);

    await messages.claimMessageForGeneration(pool, first.assistant.id, 1);
    await messages.failMessage(pool, first.assistant.id, 1, {
      code: 'LLM_UNAVAILABLE',
      message: 'down',
      retryable: true,
    });
    const second = await ask('Second question');
    expect(second.user.seq).toBe(3);

    // Only the latest assistant message can be regenerated.
    expect(await messages.resetFailedMessage(pool, OWNER, first.assistant.id)).toBeNull();
  });

  it('completes an answer once and stores its citations', async () => {
    const doc = await newDocument();
    const chat = await chats.createChat(pool, { ownerId: OWNER, documentId: doc.id, title: 'T' });
    const { assistant } = await messages.insertExchange(pool, chat.id, 'Q');

    expect(await messages.completeMessage(pool, assistant.id, 1, answer())).toBeNull(); // not claimed yet
    expect(await messages.claimMessageForGeneration(pool, assistant.id, 1)).not.toBeNull();
    expect(await messages.claimMessageForGeneration(pool, assistant.id, 1)).toBeNull(); // only once

    const done = await messages.completeMessage(pool, assistant.id, 1, answer());
    expect(done).toMatchObject({ status: 'complete', answer_status: 'answered', dropped_quotes: 1 });

    await messages.insertCitations(pool, assistant.id, [
      {
        marker: 1,
        chunkId: null,
        quote: 'Hello',
        startOffset: 0,
        endOffset: 5,
        sectionPath: ['A'],
        pageStart: 1,
        pageEnd: 1,
        matchType: 'exact',
      },
    ]);
    const citations = await messages.listCitations(pool, [assistant.id]);
    expect(citations.get(assistant.id)).toMatchObject([{ marker: 1, quote: 'Hello', section_path: ['A'] }]);

    expect(await messages.findMessage(pool, OWNER, assistant.id)).toMatchObject({ document_id: doc.id });
    expect(await messages.findMessage(pool, OTHER, assistant.id)).toBeNull();
  });
});

function answer(): messages.CompletedAnswer {
  return {
    content: 'Hello [^1]',
    answerStatus: 'answered',
    retrievalQuery: 'q',
    retrieval: { strategy: 'all', passages: [] },
    provider: 'fake',
    model: 'fake',
    usage: { inputTokens: 1, outputTokens: 2 },
    droppedQuotes: 1,
  };
}
