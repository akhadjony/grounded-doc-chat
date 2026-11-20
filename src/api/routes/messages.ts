import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import type { Redis } from 'ioredis';
import { AppError, Errors } from '../../errors.js';
import { findMessage, listCitations, type MessageWithContext } from '../../db/messages.repo.js';
import { retryAnswer, type ChatServiceDeps } from '../../answering/chat-service.js';
import {
  answerStreamKey,
  readStreamEntries,
  streamExists,
  TERMINAL_EVENTS,
  type StreamEntry,
} from '../../answering/events.js';
import { createRedis } from '../../queue/redis.js';
import { toMessageDto } from '../../dto.js';
import { ErrorResponses, MessageDto, MessageParams, RetryAnswerResponse } from '../schemas.js';

const LAST_EVENT_ID = /^\d+-\d+$/;

export const messageRoutes: FastifyPluginAsyncTypebox<ChatServiceDeps> = async (app, deps) => {
  const { pool, config } = deps;
  // Open SSE connections, closed on shutdown so app.close() does not wait for idle streams.
  const openStreams = new Set<() => void>();
  app.addHook('onClose', async () => {
    for (const close of openStreams) close();
  });

  const loadMessage = async (ownerId: string, messageId: string) => {
    const message = await findMessage(pool, ownerId, messageId);
    if (!message) throw Errors.notFound('message');
    return message;
  };

  app.get(
    '/v1/messages/:messageId',
    {
      schema: {
        tags: ['messages'],
        summary: 'A message: poll this to follow an answer without streaming',
        description: 'While the answer is `pending` or `streaming`, the response carries `Retry-After: 1`.',
        params: MessageParams,
        response: { 200: MessageDto, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const message = await loadMessage(request.user.id, request.params.messageId);
      if (message.status === 'pending' || message.status === 'streaming') reply.header('retry-after', '1');
      const citations = (await listCitations(pool, [message.id])).get(message.id);
      return toMessageDto(message, citations);
    },
  );

  app.post(
    '/v1/messages/:messageId/retry',
    {
      schema: {
        tags: ['messages'],
        summary: 'Regenerate a failed answer (the latest answer of its chat only)',
        params: MessageParams,
        response: { 202: RetryAnswerResponse, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const message = await retryAnswer(deps, request.user.id, request.params.messageId);
      return reply
        .code(202)
        .send({ assistantMessage: toMessageDto(message), streamUrl: `/v1/messages/${message.id}/stream` });
    },
  );

  app.get(
    '/v1/messages/:messageId/stream',
    {
      schema: {
        tags: ['messages'],
        summary: 'Server-Sent Events stream of an answer',
        description:
          'Events: `status`, `delta`, `citation`, `done` (final message), `error`. Every event has an `id`; ' +
          'reconnect with the `Last-Event-ID` header to resume without duplicates. Works for finished answers ' +
          'too (replay). See docs/INTEGRATION.md.',
        params: MessageParams,
        response: { 200: Type.String({ description: 'text/event-stream' }), ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const message = await loadMessage(request.user.id, request.params.messageId);
      if (message.role !== 'assistant')
        throw Errors.validation('Only answers (assistant messages) have a stream.');
      const header = request.headers['last-event-id'];
      let lastId = typeof header === 'string' && LAST_EVENT_ID.test(header) ? header : '0';
      const key = answerStreamKey(message.id, message.generation);

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no', // disable proxy buffering (nginx)
      });
      res.write('retry: 2000\n\n');

      let closed = false;
      let reader: Redis | null = null;
      const close = () => {
        if (closed) return;
        closed = true;
        reader?.disconnect(); // aborts a pending blocking XREAD
        if (!res.writableEnded) res.end();
      };
      openStreams.add(close);
      // The response's 'close' is the reliable signal that the client went away.
      res.on('close', close);

      try {
        reader = createRedis(config.redisUrl, 'blocking', 'sse-reader');
        reader.on('error', () => undefined); // surfaced by the read loop below
        // A finished answer whose events have expired is answered from Postgres right away.
        if (isFinished(message) && !(await streamExists(reader, key))) {
          await writeEvent(res, await synthesizedEnd(message));
          return;
        }
        while (!closed) {
          let entries: StreamEntry[] | null;
          try {
            entries = await readStreamEntries(reader, key, lastId, config.answers.sseHeartbeatMs);
          } catch (err) {
            if (closed) break;
            request.log.warn({ err }, 'answer stream read failed');
            await writeEvent(res, await synthesizedEnd(await loadMessage(request.user.id, message.id)));
            break;
          }
          if (closed) break;
          if (entries === null) {
            // No events for a heartbeat interval (15 s): keep proxies happy, and make sure the answer did not finish
            // without events (e.g. the sweeper failed a dead job before it published anything).
            res.write(': keep-alive\n\n');
            const current = await loadMessage(request.user.id, message.id);
            if (isFinished(current) && !(await streamExists(reader, key))) {
              await writeEvent(res, await synthesizedEnd(current));
              break;
            }
            continue;
          }
          let terminal = false;
          for (const entry of entries) {
            await writeEvent(res, entry);
            lastId = entry.id;
            terminal ||= TERMINAL_EVENTS.has(entry.event);
          }
          if (terminal) break;
        }
      } catch (error) {
        // After hijack Fastify can no longer send an error response: end the stream with a terminal
        // event instead (e.g. the message was deleted while the client was listening).
        if (!closed) {
          const notFound = error instanceof AppError && error.statusCode === 404;
          if (!notFound) request.log.error({ err: error }, 'answer stream failed');
          res.write(
            `event: error\ndata: ${JSON.stringify({
              code: notFound ? 'MESSAGE_NOT_FOUND' : 'INTERNAL',
              message: notFound ? 'The message no longer exists.' : 'The stream failed. Reload the message.',
              retryable: !notFound,
            })}\n\n`,
          );
        }
      } finally {
        openStreams.delete(close);
        reader?.disconnect();
        close();
      }
    },
  );

  /** A finished answer whose events are gone (expired): send the persisted result instead. */
  async function synthesizedEnd(message: MessageWithContext): Promise<StreamEntry> {
    const citations = (await listCitations(pool, [message.id])).get(message.id);
    return message.status === 'failed'
      ? {
          id: `${Date.now()}-0`,
          event: 'error',
          data: JSON.stringify({
            code: message.error_code ?? 'INTERNAL',
            message: message.error_message ?? 'The answer failed.',
            retryable: message.error_retryable ?? true,
          }),
        }
      : {
          id: `${Date.now()}-0`,
          event: 'done',
          data: JSON.stringify({ message: toMessageDto(message, citations) }),
        };
  }
};

function isFinished(message: MessageWithContext): boolean {
  return message.status === 'complete' || message.status === 'failed';
}

async function writeEvent(res: ServerResponse, entry: StreamEntry): Promise<void> {
  const ok = res.write(`id: ${entry.id}\nevent: ${entry.event}\ndata: ${entry.data}\n\n`);
  if (!ok) await once(res, 'drain'); // respect backpressure from slow clients
}
