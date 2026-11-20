import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { Pool } from '../db/pool.js';
import { findStaleDocuments, markDocumentFailed } from '../db/documents.repo.js';
import { failMessage, findStaleAnswers } from '../db/messages.repo.js';
import { answerJobId, enqueueIngestion, ingestionJobId, type Queues } from '../queue/queues.js';
import { AnswerEventPublisher, answerStreamKey } from '../answering/events.js';

export interface SweeperDeps {
  pool: Pool;
  redis: Redis;
  queues: Queues;
  config: Config;
  logger: Logger;
}

export interface SweepResult {
  requeuedDocuments: number;
  failedDocuments: number;
  failedAnswers: number;
}

const BATCH = 100;
const IN_PROGRESS = new Set(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']);

/**
 * Recovers work that the queue can no longer finish on its own (docs/DESIGN.md §7):
 * - documents queued or processing without a live job (enqueue failed after commit, Redis data
 *   loss): re-enqueued with the same deterministic job id, so this is a no-op if the job exists;
 * - documents whose job already failed but whose row never got the failure (e.g. DB hiccup);
 * - answers pending/streaming without a live job (worker died): failed with
 *   GENERATION_INTERRUPTED (retryable), and the waiting SSE clients are told.
 * Every action is idempotent, so running it on several replicas at once is safe.
 */
export async function sweep(deps: SweeperDeps, now = new Date()): Promise<SweepResult> {
  const { pool, queues, config, logger } = deps;
  const result: SweepResult = { requeuedDocuments: 0, failedDocuments: 0, failedAnswers: 0 };

  const documents = await findStaleDocuments(pool, {
    queuedBefore: new Date(now.getTime() - config.sweeper.queuedAfterMs),
    processingBefore: new Date(now.getTime() - config.sweeper.processingAfterMs),
    limit: BATCH,
  });
  for (const doc of documents) {
    const jobId = ingestionJobId({ documentId: doc.id, run: doc.ingestion_run });
    const job = await queues.ingestion.getJob(jobId);
    const state = job ? await job.getState() : 'missing';
    if (IN_PROGRESS.has(state)) continue;
    if (state === 'failed') {
      await markDocumentFailed(pool, doc.id, doc.ingestion_run, {
        code: 'INGESTION_FAILED',
        message: 'Processing failed. Retry the document.',
        retryable: true,
      });
      result.failedDocuments++;
      continue;
    }
    // Missing, or completed while the row says otherwise: run it again.
    if (job) await job.remove().catch(() => undefined);
    await enqueueIngestion(queues, { documentId: doc.id, run: doc.ingestion_run });
    result.requeuedDocuments++;
    logger.warn({ documentId: doc.id, state }, 'sweeper re-enqueued a document');
  }

  const answers = await findStaleAnswers(pool, {
    before: new Date(now.getTime() - config.sweeper.answerAfterMs),
    limit: BATCH,
  });
  for (const message of answers) {
    const job = await queues.answers.getJob(
      answerJobId({ messageId: message.id, generation: message.generation }),
    );
    const state = job ? await job.getState() : 'missing';
    if (state === 'waiting' || state === 'delayed' || state === 'prioritized') continue; // backlog, not dead
    if (state === 'active' && message.status === 'pending') continue;
    const failure = {
      code: 'GENERATION_INTERRUPTED',
      message: 'Generating the answer was interrupted. Try again.',
      retryable: true,
    };
    if (await failMessage(pool, message.id, message.generation, failure)) {
      const events = new AnswerEventPublisher(
        deps.redis,
        answerStreamKey(message.id, message.generation),
        config.answers.streamTtlSeconds,
        logger,
      );
      await events.publish('error', failure);
      await events.close();
      result.failedAnswers++;
      logger.warn({ messageId: message.id, state }, 'sweeper failed an interrupted answer');
    }
  }
  return result;
}

const MAINTENANCE_QUEUE = 'maintenance';

/**
 * Runs `sweep` on a BullMQ job scheduler: one execution per interval across all worker replicas.
 */
export async function startSweeper(
  deps: SweeperDeps,
  connection: Redis,
): Promise<{ close(): Promise<void> }> {
  const queue = new Queue(MAINTENANCE_QUEUE, { connection: deps.redis });
  await queue.upsertJobScheduler(
    'sweeper',
    { every: deps.config.sweeper.intervalMs },
    { name: 'sweep', opts: { removeOnComplete: { count: 10 }, removeOnFail: { count: 50 } } },
  );
  const worker = new Worker(
    MAINTENANCE_QUEUE,
    async () => {
      const result = await sweep(deps);
      if (result.requeuedDocuments || result.failedDocuments || result.failedAnswers) {
        deps.logger.info(result, 'sweep finished');
      }
      return result;
    },
    { connection, concurrency: 1 },
  );
  worker.on('error', (err) => deps.logger.error({ err }, 'sweeper worker error'));
  return {
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
