import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { QueueNames, type AnswerJob } from '../queue/queues.js';
import { generateAnswer, type AnswerDeps, type AnswerOutcome } from './pipeline.js';

/**
 * Answers are I/O-bound (waiting on the model), so concurrency is high. The pipeline handles and
 * persists its own failures; a job only fails here if even that was impossible (e.g. Postgres down),
 * in which case the sweeper later marks the message failed.
 */
export function createAnswerWorker(deps: AnswerDeps, connection: Redis): Worker<AnswerJob, AnswerOutcome> {
  return new Worker<AnswerJob, AnswerOutcome>(QueueNames.answers, (job) => generateAnswer(deps, job.data), {
    connection,
    concurrency: deps.config.answers.concurrency,
  });
}
