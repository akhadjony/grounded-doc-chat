import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/api/app.js';
import { createContainer, type Container } from '../../src/container.js';
import { startWorkers, type RunningWorkers } from '../../src/workers.js';
import { withTransaction } from '../../src/db/pool.js';
import { insertDocument } from '../../src/db/documents.repo.js';
import { answerStreamKey } from '../../src/answering/events.js';
import { FakeChatModel } from '../../src/answering/llm/fake.js';
import { ModelError, type AnswerRequest, type ChatModel } from '../../src/answering/llm/chat-model.js';
import type { ModelEvent } from '../../src/answering/types.js';
import { resetState, testConfig, waitFor } from './helpers.js';
import { readSse, type SseEvent } from './sse.js';

/** Lets a test change the model the running workers use. */
class SwitchableModel implements ChatModel {
  lastRequest: AnswerRequest | null = null;
  constructor(public current: ChatModel) {}
  get provider() {
    return this.current.provider;
  }
  get model() {
    return this.current.model;
  }
  streamAnswer(request: AnswerRequest) {
    this.lastRequest = request;
    return this.current.streamAnswer(request);
  }
  complete(request: Parameters<ChatModel['complete']>[0]) {
    return this.current.complete(request);
  }
}

const failingModel: ChatModel = {
  provider: 'fake',
  model: 'failing',
  async *streamAnswer(): AsyncIterable<ModelEvent> {
    yield { type: 'text', text: 'Partial text that must be discarded ' };
    throw new ModelError('LLM_RATE_LIMITED', 'The language model is rate-limited. Try again shortly.', true);
  },
  complete: () => Promise.resolve(''),
};

interface Message {
  id: string;
  status: string;
  content: string;
  answerStatus: string | null;
  citations: { marker: number; quote: string; start: number; end: number; section: string[] }[];
  error: { code: string; retryable: boolean } | null;
  meta: { retrievalQuery: string } | null;
}

describe('chat API: question to streamed, grounded answer', () => {
  let container: Container;
  let app: App;
  let workers: RunningWorkers;
  let baseUrl: string;
  const model = new SwitchableModel(new FakeChatModel());

  beforeAll(async () => {
    container = createContainer(testConfig(), 'test');
    app = await buildApp(container);
    await app.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    workers = startWorkers(container, { chatModel: model });
  });
  afterAll(async () => {
    await workers.close();
    await app.close();
    await container.close();
  });
  beforeEach(async () => {
    model.current = new FakeChatModel();
    await resetState(container.pool, container.redis);
  });

  async function readyDocument(): Promise<{ id: string; text: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/documents',
      payload: { content: readFileSync(new URL('../fixtures/sample-paper.md', import.meta.url), 'utf8') },
    });
    const id = res.json<{ id: string }>().id;
    await waitFor(
      async () =>
        (await app.inject({ url: `/v1/documents/${id}` })).json<{ status: string }>().status === 'ready',
    );
    const text = (await app.inject({ url: `/v1/documents/${id}/content` })).json<{ text: string }>().text;
    return { id, text };
  }

  async function newChat(documentId: string): Promise<string> {
    const res = await app.inject({ method: 'POST', url: `/v1/documents/${documentId}/chats` });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  async function ask(chatId: string, content: string) {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/chats/${chatId}/messages`,
      payload: { content },
    });
    return {
      status: res.statusCode,
      body: res.json<{ assistantMessage: Message; streamUrl: string; error?: { code: string } }>(),
    };
  }

  const doneMessage = (events: SseEvent[]) => (events.at(-1)!.data as { message: Message }).message;
  const deltas = (events: SseEvent[]) =>
    events
      .filter((e) => e.event === 'delta')
      .map((e) => (e.data as { text: string }).text)
      .join('');

  it('streams progress, text and verified citations, then persists the same answer', async () => {
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { status, body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');
    expect(status).toBe(202);
    expect(body.assistantMessage).toMatchObject({ status: 'pending', content: '' });

    const events = await readSse(baseUrl + body.streamUrl);
    expect(events[0]).toMatchObject({ event: 'status', data: { phase: 'retrieving' } });
    expect(events[1]).toMatchObject({ event: 'status', data: { phase: 'generating', passages: 8 } });
    expect(events.at(-1)!.event).toBe('done');
    const ids = events.map((e) => e.id!);
    expect([...ids].sort()).toEqual(ids); // monotonically increasing stream ids

    const final = doneMessage(events);
    expect(final).toMatchObject({ status: 'complete', answerStatus: 'answered' });
    expect(deltas(events)).toBe(final.content); // what streamed is what was stored
    expect(final.content).toMatch(/\[\^1\]/);
    const streamedCitations = events.filter((e) => e.event === 'citation').map((e) => e.data);
    expect(streamedCitations).toEqual(final.citations);
    for (const citation of final.citations) {
      expect(doc.text.slice(citation.start, citation.end)).toBe(citation.quote); // quotes are real
    }
    expect(final.citations[0]!.quote).toContain('12,400 questions');
    expect(final.citations[0]!.section).toEqual(['4 Experimental Setup', '4.1 Datasets']);

    const polled = await app.inject({ url: `/v1/messages/${final.id}` });
    expect(polled.json()).toEqual(final);
    const chat = await app.inject({ url: `/v1/chats/${chatId}` });
    expect(chat.json()).toMatchObject({
      title: 'How many questions does LongQA-Bench contain?',
      messages: [{ role: 'user' }, { role: 'assistant', status: 'complete' }],
    });
  });

  it('answers a follow-up using the conversation', async () => {
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const first = await ask(chatId, 'How many questions does LongQA-Bench contain?');
    await readSse(baseUrl + first.body.streamUrl);

    const followUp = await ask(chatId, 'And how many documents?');
    const final = doneMessage(await readSse(baseUrl + followUp.body.streamUrl));
    // The model got the previous exchange (without citation markers) and the new question.
    expect(model.lastRequest!.question).toBe('And how many documents?');
    expect(model.lastRequest!.history).toHaveLength(2);
    expect(model.lastRequest!.history[1]!.content).not.toMatch(/\[\^\d+\]/);
    expect(final.answerStatus).toBe('answered');
    expect(final.meta!.retrievalQuery).toBe(
      'How many questions does LongQA-Bench contain? And how many documents?',
    );
    expect(final.citations.map((c) => c.quote).join(' ')).toContain('3,100 documents');
  });

  it('says clearly when the document does not answer the question', async () => {
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { body } = await ask(chatId, 'What is the carbon footprint of training?');
    const final = doneMessage(await readSse(baseUrl + body.streamUrl));
    expect(final).toMatchObject({ status: 'complete', answerStatus: 'not_found', citations: [] });
    expect(final.content).not.toMatch(/NOT_FOUND/);
  });

  it('resumes a dropped stream from Last-Event-ID without losing or repeating events', async () => {
    model.current = new FakeChatModel({ tokenDelayMs: 15 });
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');

    const firstPart = await readSse(baseUrl + body.streamUrl, { stopAfter: 3 });
    expect(firstPart).toHaveLength(3);
    const rest = await readSse(baseUrl + body.streamUrl, { lastEventId: firstPart.at(-1)!.id });
    const all = [...firstPart, ...rest];
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
    expect(deltas(all)).toBe(doneMessage(all).content);
  });

  it('replays a finished answer, and serves it from Postgres once the stream has expired', async () => {
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');
    const live = await readSse(baseUrl + body.streamUrl);

    const replay = await readSse(baseUrl + body.streamUrl);
    expect(replay.map((e) => e.id)).toEqual(live.map((e) => e.id));

    await container.redis.del(answerStreamKey(body.assistantMessage.id, 1));
    const fromDatabase = await readSse(baseUrl + body.streamUrl);
    expect(fromDatabase).toHaveLength(1);
    expect(doneMessage(fromDatabase)).toEqual(doneMessage(live));
  });

  it('allows one answer at a time per chat, and exposes progress to pollers', async () => {
    model.current = new FakeChatModel({ tokenDelayMs: 15 });
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const first = await ask(chatId, 'How many questions does LongQA-Bench contain?');

    const second = await ask(chatId, 'What optimizer was used?');
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({ code: 'ANSWER_IN_PROGRESS' });

    const polled = await app.inject({ url: `/v1/messages/${first.body.assistantMessage.id}` });
    expect(['pending', 'streaming']).toContain(polled.json<Message>().status);
    expect(polled.headers['retry-after']).toBe('1');

    await readSse(baseUrl + first.body.streamUrl);
    expect((await ask(chatId, 'What optimizer was used?')).status).toBe(202);
  });

  it('refuses questions until the document is ready', async () => {
    const queued = await withTransaction(container.pool, (tx) =>
      insertDocument(
        tx,
        {
          ownerId: 'local-user',
          title: 'Q',
          filename: null,
          mediaType: 'text/plain',
          sizeBytes: 1,
          sha256: 'x',
        },
        Buffer.from('x'),
      ),
    );
    const chatId = await newChat(queued.id);
    const res = await ask(chatId, 'Anything?');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'DOCUMENT_NOT_READY' });
  });

  it('reports a model failure on the stream, discards partial text, and regenerates on retry', async () => {
    model.current = failingModel;
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');

    const events = await readSse(baseUrl + body.streamUrl);
    expect(events.at(-1)).toMatchObject({
      event: 'error',
      data: { code: 'LLM_RATE_LIMITED', retryable: true },
    });
    const failed = (await app.inject({ url: `/v1/messages/${body.assistantMessage.id}` })).json<Message>();
    expect(failed).toMatchObject({
      status: 'failed',
      content: '',
      error: { code: 'LLM_RATE_LIMITED', retryable: true },
    });

    model.current = new FakeChatModel();
    const retry = await app.inject({ method: 'POST', url: `/v1/messages/${body.assistantMessage.id}/retry` });
    expect(retry.statusCode).toBe(202);
    const final = doneMessage(await readSse(baseUrl + retry.json<{ streamUrl: string }>().streamUrl));
    expect(final).toMatchObject({
      id: body.assistantMessage.id,
      status: 'complete',
      answerStatus: 'answered',
    });

    const again = await app.inject({ method: 'POST', url: `/v1/messages/${body.assistantMessage.id}/retry` });
    expect(again.json()).toMatchObject({ error: { code: 'MESSAGE_NOT_RETRYABLE' } });
  });

  it('ends the stream with an error when the document is deleted mid-answer', async () => {
    model.current = new FakeChatModel({ tokenDelayMs: 20 });
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    const { body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');
    const listening = readSse(baseUrl + body.streamUrl);
    await waitFor(
      async () =>
        (await app.inject({ url: `/v1/messages/${body.assistantMessage.id}` })).json<Message>().status ===
        'streaming',
    );
    expect((await app.inject({ method: 'DELETE', url: `/v1/documents/${doc.id}` })).statusCode).toBe(204);

    const events = await listening;
    expect(events.at(-1)?.event).toBe('error');
    expect(['DOCUMENT_UNAVAILABLE', 'MESSAGE_NOT_FOUND']).toContain(
      (events.at(-1)!.data as { code: string }).code,
    );
  });

  it('validates input and ids', async () => {
    const doc = await readyDocument();
    const chatId = await newChat(doc.id);
    expect((await ask(chatId, '   ')).status).toBe(400);
    expect((await ask('00000000-0000-4000-8000-000000000000', 'Hi?')).status).toBe(404);
    const chat = (await app.inject({ url: `/v1/chats/${chatId}` })).json<{ messages: unknown[] }>();
    expect(chat.messages).toEqual([]);

    const { body } = await ask(chatId, 'How many questions does LongQA-Bench contain?');
    await readSse(baseUrl + body.streamUrl);
    const userMessageId = (await app.inject({ url: `/v1/chats/${chatId}` })).json<{
      messages: { id: string }[];
    }>().messages[0]!.id;
    const stream = await app.inject({ url: `/v1/messages/${userMessageId}/stream` });
    expect(stream.statusCode).toBe(400);
    const list = await app.inject({ url: `/v1/documents/${doc.id}/chats` });
    expect(list.json()).toMatchObject({ items: [{ id: chatId }] });
  });
});
