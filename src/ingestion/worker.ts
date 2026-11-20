import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { errorMessage } from '../errors.js';
import { markDocumentFailed, recordDocumentRetry } from '../db/documents.repo.js';
import { QueueNames, type IngestionJob } from '../queue/queues.js';
import { PermanentIngestionError, TransientIngestionError } from './errors.js';
import { ingestDocument, type IngestionDeps, type IngestionOutcome } from './pipeline.js';

/**
 * Runs the ingestion pipeline and turns failures into document states:
 * - permanent (bad input): fail now, no retries (UnrecoverableError);
 * - transient: record the attempt and let BullMQ retry with backoff; fail after the last attempt.
 */
export function createIngestionWorker(
  deps: IngestionDeps,
  connection: Redis,
): Worker<IngestionJob, IngestionOutcome> {
  const { pool, logger, config } = deps;

  return new Worker<IngestionJob, IngestionOutcome>(
    QueueNames.ingestion,
    async (job: Job<IngestionJob, IngestionOutcome>) => {
      const { documentId, run } = job.data;
      const attempt = job.attemptsMade + 1;
      const maxAttempts = job.opts.attempts ?? 1;
      const log = logger.child({ jobId: job.id, documentId, run, attempt });
      const started = Date.now();
      try {
        const outcome = await ingestDocument(deps, job.data);
        log.info({ outcome, ms: Date.now() - started }, 'ingestion job finished');
        return outcome;
      } catch (error) {
        if (error instanceof PermanentIngestionError) {
          log.warn({ code: error.code }, 'document rejected');
          await markDocumentFailed(pool, documentId, run, {
            code: error.code,
            message: error.message,
            retryable: false,
          });
          throw new UnrecoverableError(error.message);
        }

        const code = error instanceof TransientIngestionError ? error.code : 'INGESTION_FAILED';
        log.error(
          { err: error, cause: errorMessage((error as Error).cause), code },
          'ingestion attempt failed',
        );
        if (attempt >= maxAttempts) {
          await markDocumentFailed(pool, documentId, run, {
            code,
            message:
              code === 'EMBEDDING_FAILED'
                ? `The embedding model was unavailable after ${maxAttempts} attempts. Retry the document later.`
                : `Processing failed after ${maxAttempts} attempts. Retry the document later.`,
            retryable: true,
          });
        } else {
          await recordDocumentRetry(pool, documentId, run, `Attempt ${attempt} failed; retrying.`);
        }
        throw error;
      }
    },
    {
      connection,
      concurrency: config.ingestion.concurrency,
      // Extraction and embedding of a large PDF can take a while; keep the lock alive meanwhile.
      lockDuration: 120_000,
    },
  );
}
