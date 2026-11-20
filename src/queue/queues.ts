import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Config } from '../config.js';

export const QueueNames = {
  ingestion: 'ingestion',
  answers: 'answers',
} as const;

export interface IngestionJob {
  documentId: string;
  /** documents.ingestion_run at enqueue time; stale runs are ignored by the pipeline. */
  run: number;
}

export interface AnswerJob {
  messageId: string;
  /** messages.generation at enqueue time; a retried answer gets a new generation. */
  generation: number;
}

// Deterministic job ids make enqueueing idempotent: BullMQ ignores an add whose id already exists.
// (BullMQ forbids ':' in custom ids, hence '_'.)
export const ingestionJobId = (job: IngestionJob): string => `${job.documentId}_${job.run}`;
export const answerJobId = (job: AnswerJob): string => `${job.messageId}_${job.generation}`;

export interface Queues {
  ingestion: Queue<IngestionJob>;
  answers: Queue<AnswerJob>;
  close(): Promise<void>;
}

export function createQueues(connection: Redis, config: Config): Queues {
  const ingestion = new Queue<IngestionJob>(QueueNames.ingestion, {
    connection,
    defaultJobOptions: {
      attempts: config.ingestion.attempts,
      backoff: { type: 'exponential', delay: config.ingestion.backoffMs },
      removeOnComplete: { age: 24 * 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
  const answers = new Queue<AnswerJob>(QueueNames.answers, {
    connection,
    defaultJobOptions: {
      // Never retried by the queue: once text has streamed, a silent retry would produce a
      // different answer under the same message. Provider SDKs retry before streaming starts.
      attempts: 1,
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 24 * 3600 },
    },
  });
  return {
    ingestion,
    answers,
    async close() {
      await Promise.allSettled([ingestion.close(), answers.close()]);
    },
  };
}

export async function enqueueIngestion(queues: Queues, job: IngestionJob): Promise<void> {
  await queues.ingestion.add('ingest', job, { jobId: ingestionJobId(job) });
}

export async function enqueueAnswer(queues: Queues, job: AnswerJob): Promise<void> {
  await queues.answers.add('answer', job, { jobId: answerJobId(job) });
}
