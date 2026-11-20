import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { AppError, Errors } from '../errors.js';
import { isPgError, PgErrorCode, withTransaction, type Pool } from '../db/pool.js';
import { findDocument } from '../db/documents.repo.js';
import { createChat, lockChat, touchChat, type ChatRow } from '../db/chats.repo.js';
import {
  failMessage,
  findMessage,
  insertExchange,
  resetFailedMessage,
  type MessageRow,
} from '../db/messages.repo.js';
import { enqueueAnswer, type Queues } from '../queue/queues.js';

export interface ChatServiceDeps {
  pool: Pool;
  queues: Queues;
  config: Config;
  logger: Logger;
}

export async function startChat(
  deps: ChatServiceDeps,
  ownerId: string,
  documentId: string,
  title: string | null,
): Promise<ChatRow> {
  const doc = await findDocument(deps.pool, ownerId, documentId);
  if (!doc) throw Errors.notFound('document');
  return createChat(deps.pool, { ownerId, documentId, title });
}

/**
 * Stores the question and a pending answer, then queues the answer. The chat row lock serializes
 * concurrent sends; the database itself guarantees one answer in flight per chat.
 */
export async function askQuestion(
  deps: ChatServiceDeps,
  ownerId: string,
  chatId: string,
  rawQuestion: string,
): Promise<{ user: MessageRow; assistant: MessageRow }> {
  const question = rawQuestion.trim();
  if (!question) throw Errors.validation('The question is empty.');
  if (question.length > deps.config.limits.maxQuestionChars) {
    throw Errors.validation(`Questions are limited to ${deps.config.limits.maxQuestionChars} characters.`);
  }

  const exchange = await withTransaction(deps.pool, async (tx) => {
    const chat = await lockChat(tx, ownerId, chatId);
    if (!chat) throw Errors.notFound('chat');
    const doc = await findDocument(tx, ownerId, chat.document_id);
    if (!doc) throw Errors.notFound('document');
    if (doc.status === 'failed') {
      throw Errors.conflict(
        'DOCUMENT_FAILED',
        'The document could not be processed, so it cannot be queried.',
        {
          documentStatus: doc.status,
          error: doc.error_code,
        },
      );
    }
    if (doc.status !== 'ready') {
      throw Errors.conflict(
        'DOCUMENT_NOT_READY',
        'The document is still being prepared. Try again shortly.',
        {
          documentStatus: doc.status,
        },
      );
    }
    try {
      const pair = await insertExchange(tx, chatId, question);
      if (!chat.title) await touchChat(tx, chatId, titleFrom(question));
      return pair;
    } catch (error) {
      if (isPgError(error, PgErrorCode.uniqueViolation, 'messages_one_answer_in_flight')) {
        throw Errors.conflict(
          'ANSWER_IN_PROGRESS',
          'An answer is still being generated in this chat. Wait for it to finish.',
        );
      }
      throw error;
    }
  });

  await enqueueOrFail(deps, exchange.assistant);
  return exchange;
}

/** Regenerates the latest answer of a chat after a failure, under a new generation. */
export async function retryAnswer(
  deps: ChatServiceDeps,
  ownerId: string,
  messageId: string,
): Promise<MessageRow> {
  const reset = await withTransaction(deps.pool, async (tx) => {
    const message = await findMessage(tx, ownerId, messageId);
    if (!message) throw Errors.notFound('message');
    await lockChat(tx, ownerId, message.chat_id);
    try {
      return await resetFailedMessage(tx, ownerId, messageId);
    } catch (error) {
      if (isPgError(error, PgErrorCode.uniqueViolation, 'messages_one_answer_in_flight')) return null;
      throw error;
    }
  });
  if (!reset) {
    throw Errors.conflict(
      'MESSAGE_NOT_RETRYABLE',
      'Only the latest answer of a chat can be retried, and only after it failed.',
    );
  }
  await enqueueOrFail(deps, reset);
  return reset;
}

/** If the job cannot be queued, fail the answer right away instead of leaving it pending. */
async function enqueueOrFail(deps: ChatServiceDeps, assistant: MessageRow): Promise<void> {
  try {
    await enqueueAnswer(deps.queues, { messageId: assistant.id, generation: assistant.generation });
  } catch (error) {
    deps.logger.error({ err: error, messageId: assistant.id }, 'could not enqueue answer');
    await failMessage(deps.pool, assistant.id, assistant.generation, {
      code: 'QUEUE_UNAVAILABLE',
      message: 'The answer could not be scheduled. Try again.',
      retryable: true,
    });
    throw new AppError('QUEUE_UNAVAILABLE', 'The answer could not be scheduled. Try again.', {
      statusCode: 503,
      retryable: true,
      cause: error,
    });
  }
}

function titleFrom(question: string): string {
  const oneLine = question.replace(/\s+/g, ' ').trim();
  return oneLine.length <= 80 ? oneLine : `${oneLine.slice(0, 79).trimEnd()}…`;
}
