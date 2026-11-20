import type { Redis } from 'ioredis';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { errorMessage } from '../errors.js';
import { withTransaction, type Pool } from '../db/pool.js';
import { findDocumentForWorker } from '../db/documents.repo.js';
import { touchChat } from '../db/chats.repo.js';
import {
  claimMessageForGeneration,
  completeMessage,
  failMessage,
  findMessageForWorker,
  insertCitations,
  listCitations,
  listHistory,
  type MessageRow,
} from '../db/messages.repo.js';
import type { AnswerJob } from '../queue/queues.js';
import type { Embedder } from '../retrieval/embeddings/embedder.js';
import { retrievePassages } from '../retrieval/retriever.js';
import { toCitationDto, toMessageDto } from '../dto.js';
import { AnswerComposer } from './composer.js';
import { AnswerEventPublisher, answerStreamKey } from './events.js';
import { ModelError, stripMarkers, type ChatModel, type ConversationTurn } from './llm/chat-model.js';
import { buildSearchQuery } from './query-rewrite.js';
import type { AnswerEvent, ModelEvent, Passage } from './types.js';

export interface AnswerDeps {
  pool: Pool;
  redis: Redis;
  chatModel: ChatModel;
  embedder: Embedder | null;
  config: Config;
  logger: Logger;
}

export type AnswerOutcome = 'complete' | 'failed' | 'skipped';

export interface Failure {
  code: string;
  message: string;
  retryable: boolean;
}

/** Failures that are about the request rather than the model. */
export class AnswerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AnswerError';
  }
}

/**
 * Produces one answer: claim the message, rewrite the follow-up into a search query, retrieve
 * passages, stream the model through the composer (verification, markers) into the event log,
 * then persist the result in one transaction. Every failure ends in a persisted `failed` status and
 * an `error` event, so a waiting client is never left hanging.
 */
export async function generateAnswer(deps: AnswerDeps, job: AnswerJob): Promise<AnswerOutcome> {
  const { pool, config } = deps;
  const claimed = await claimMessageForGeneration(pool, job.messageId, job.generation);
  if (!claimed) return handleUnclaimable(deps, job); // already done, retried, deleted, or interrupted
  const message = await findMessageForWorker(pool, claimed.id);
  if (!message) return 'skipped';

  const log = deps.logger.child({
    messageId: message.id,
    chatId: message.chat_id,
    generation: job.generation,
  });
  const events = new AnswerEventPublisher(
    deps.redis,
    answerStreamKey(message.id, job.generation),
    config.answers.streamTtlSeconds,
    log,
  );
  const timeout = new AbortController();
  const timer = setTimeout(
    () =>
      timeout.abort(new ModelError('GENERATION_TIMEOUT', 'The answer took too long and was stopped.', true)),
    config.answers.timeoutMs,
  );
  const started = Date.now();

  try {
    await events.publish('status', { phase: 'retrieving' });

    const doc = await findDocumentForWorker(pool, message.document_id);
    if (!doc || doc.status !== 'ready') {
      throw new AnswerError('DOCUMENT_UNAVAILABLE', 'The document is no longer available.', false);
    }
    const { question, history } = await loadConversation(pool, message, config.answers.historyMessages);

    const search = await buildSearchQuery(
      deps,
      { mode: config.answers.queryRewrite, timeoutMs: config.answers.rewriteTimeoutMs },
      question,
      history,
    );
    const retrieval = await retrievePassages(deps, config.retrieval, {
      documentId: doc.id,
      documentEmbeddingModel: doc.embedding_model,
      query: search.query,
    });
    const passages: Passage[] = retrieval.passages.map((p, i) => ({
      index: i + 1,
      chunkId: p.chunk.id,
      content: p.chunk.content,
      start: p.chunk.start_offset,
      end: p.chunk.end_offset,
      sectionPath: p.chunk.section_path,
      pageStart: p.chunk.page_start,
      pageEnd: p.chunk.page_end,
    }));
    await events.publish('status', { phase: 'generating', passages: passages.length });

    const composer = new AnswerComposer(passages);
    let done: Extract<ModelEvent, { type: 'done' }> | null = null;
    for await (const event of deps.chatModel.streamAnswer({
      documentTitle: doc.title,
      question,
      history,
      passages,
      signal: timeout.signal,
    })) {
      if (event.type === 'done') done = event;
      else await emit(events, composer.push(event));
    }
    await emit(events, composer.finish());
    if (timeout.signal.aborted) throw timeout.signal.reason;

    const answer = composer.result();
    if (!answer.content) throw new AnswerError('EMPTY_ANSWER', 'The model returned an empty answer.', true);

    const completed = await withTransaction(pool, async (tx) => {
      const row = await completeMessage(tx, message.id, job.generation, {
        content: answer.content,
        answerStatus: answer.answerStatus,
        retrievalQuery: search.query,
        retrieval: retrieval.trace,
        provider: deps.chatModel.provider,
        model: done?.model ?? deps.chatModel.model,
        usage: done?.usage ?? null,
        droppedQuotes: answer.droppedQuotes,
      });
      if (!row) return null;
      await insertCitations(
        tx,
        message.id,
        answer.citations.map((c) => ({
          marker: c.marker,
          chunkId: c.chunkId,
          quote: c.quote,
          startOffset: c.start,
          endOffset: c.end,
          sectionPath: c.sectionPath,
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          matchType: c.matchType,
        })),
      );
      await touchChat(tx, message.chat_id);
      return row;
    });
    if (!completed) {
      // The chat or document was deleted (or the answer was failed by the sweeper) meanwhile:
      // nothing to store, but listeners must not keep waiting.
      await events.publish('error', {
        code: 'DOCUMENT_UNAVAILABLE',
        message: 'The chat or document was deleted while the answer was being generated.',
        retryable: false,
      });
      return 'skipped';
    }

    const citations = (await listCitations(pool, [message.id])).get(message.id) ?? [];
    await events.publish('done', { message: toMessageDto(completed, citations) });
    log.info(
      {
        ms: Date.now() - started,
        answerStatus: answer.answerStatus,
        citations: answer.citations.length,
        droppedQuotes: answer.droppedQuotes,
        rewrite: search.method,
        retrieval: retrieval.trace.strategy,
        stopReason: done?.stopReason ?? null,
        usage: done?.usage ?? null,
      },
      'answer complete',
    );
    return 'complete';
  } catch (error) {
    const failure = toFailure(error);
    log.warn(
      { code: failure.code, err: errorMessage(error), cause: errorMessage((error as Error)?.cause) },
      'answer failed',
    );
    const failed = await failMessage(pool, message.id, job.generation, failure);
    if (failed) await events.publish('error', failure);
    return 'failed';
  } finally {
    clearTimeout(timer);
    await events.close();
  }
}

/**
 * BullMQ redelivers a job whose worker died (lock expired). If the message is still `streaming`
 * for this generation, that earlier attempt was interrupted mid-answer: the partial text is gone, so
 * fail it (retryable) and tell waiting clients, instead of leaving it streaming until the sweeper runs.
 */
async function handleUnclaimable(deps: AnswerDeps, job: AnswerJob): Promise<AnswerOutcome> {
  const message = await findMessageForWorker(deps.pool, job.messageId);
  if (!message || message.status !== 'streaming' || message.generation !== job.generation) return 'skipped';
  const failure: Failure = {
    code: 'GENERATION_INTERRUPTED',
    message: 'Generating the answer was interrupted. Try again.',
    retryable: true,
  };
  if (!(await failMessage(deps.pool, message.id, job.generation, failure))) return 'skipped';
  const events = new AnswerEventPublisher(
    deps.redis,
    answerStreamKey(message.id, job.generation),
    deps.config.answers.streamTtlSeconds,
    deps.logger,
  );
  await events.publish('error', failure);
  await events.close();
  deps.logger.warn({ messageId: message.id }, 'interrupted answer marked failed');
  return 'failed';
}

async function emit(publisher: AnswerEventPublisher, events: AnswerEvent[]): Promise<void> {
  for (const event of events) {
    if (event.type === 'delta') publisher.delta(event.text);
    else await publisher.publish('citation', toCitationDto(event.citation));
  }
}

/**
 * The question is the user message right before the answer; history is the complete exchanges
 * before it (oldest first). A question whose answer failed is left out, so the model never sees
 * a question without its answer.
 */
async function loadConversation(
  pool: Pool,
  answer: MessageRow,
  historyMessages: number,
): Promise<{ question: string; history: ConversationTurn[] }> {
  const prior = await listHistory(pool, answer.chat_id, answer.seq, historyMessages + 1);
  const questionRow = prior.at(-1);
  if (!questionRow || questionRow.role !== 'user' || questionRow.seq !== answer.seq - 1) {
    throw new AnswerError('INTERNAL', 'The question for this answer could not be found.', false);
  }
  const history: ConversationTurn[] = [];
  for (let i = 0; i < prior.length - 1; i++) {
    const turn = prior[i]!;
    const next = prior[i + 1];
    if (
      turn.role === 'user' &&
      next?.role === 'assistant' &&
      next.seq === turn.seq + 1 &&
      i + 1 < prior.length - 1
    ) {
      history.push(
        { role: 'user', content: turn.content },
        { role: 'assistant', content: stripMarkers(next.content) },
      );
      i++;
    }
  }
  return { question: questionRow.content, history };
}

export function toFailure(error: unknown): Failure {
  if (error instanceof ModelError || error instanceof AnswerError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  return { code: 'INTERNAL', message: 'Something went wrong while generating the answer.', retryable: true };
}
