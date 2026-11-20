import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { AppError, Errors } from '../errors.js';
import { withTransaction, type Pool } from '../db/pool.js';
import {
  findDocument,
  insertDocument,
  requeueFailedDocument,
  type DocumentRow,
  type MediaType,
} from '../db/documents.repo.js';
import { enqueueIngestion, type Queues } from '../queue/queues.js';
import { resolveMediaType } from './media-type.js';

export interface DocumentServiceDeps {
  pool: Pool;
  queues: Queues;
  config: Config;
  logger: Logger;
}

export interface UploadInput {
  ownerId: string;
  data: Buffer;
  title?: string | undefined;
  filename?: string | null | undefined;
  declaredType?: string | null | undefined;
}

/**
 * Validates an upload, stores it and queues it for processing. The row is committed before the
 * job is enqueued: if enqueueing fails, the document is still durable and the sweeper enqueues it.
 */
export async function createDocument(deps: DocumentServiceDeps, input: UploadInput): Promise<DocumentRow> {
  const { config, pool, queues, logger } = deps;
  if (input.data.length === 0) {
    throw new AppError('EMPTY_DOCUMENT', 'The document is empty.', { statusCode: 400 });
  }
  if (input.data.length > config.limits.maxUploadBytes) {
    throw new AppError(
      'PAYLOAD_TOO_LARGE',
      `Documents are limited to ${config.limits.maxUploadBytes} bytes.`,
      {
        statusCode: 413,
      },
    );
  }
  const mediaType = resolveMediaType({
    filename: input.filename ?? null,
    declared: input.declaredType ?? null,
    head: input.data.subarray(0, 8),
  });
  if (!mediaType) {
    throw new AppError(
      'UNSUPPORTED_MEDIA_TYPE',
      'Supported formats are Markdown (.md), plain text (.txt) and PDF (.pdf).',
      { statusCode: 415 },
    );
  }

  const doc = await withTransaction(pool, (tx) =>
    insertDocument(
      tx,
      {
        ownerId: input.ownerId,
        title: deriveTitle(input, mediaType),
        filename: input.filename ?? null,
        mediaType,
        sizeBytes: input.data.length,
        sha256: createHash('sha256').update(input.data).digest('hex'),
      },
      input.data,
    ),
  );

  try {
    await enqueueIngestion(queues, { documentId: doc.id, run: doc.ingestion_run });
  } catch (error) {
    logger.error({ err: error, documentId: doc.id }, 'could not enqueue ingestion; the sweeper will retry');
  }
  return doc;
}

/** Re-runs ingestion for a failed document under a new run number. */
export async function retryDocument(
  deps: DocumentServiceDeps,
  ownerId: string,
  id: string,
): Promise<DocumentRow> {
  const doc = await requeueFailedDocument(deps.pool, ownerId, id);
  if (!doc) {
    const existing = await findDocument(deps.pool, ownerId, id);
    if (!existing) throw Errors.notFound('document');
    throw Errors.conflict(
      'DOCUMENT_NOT_FAILED',
      `Only failed documents can be retried (status: ${existing.status}).`,
    );
  }
  await enqueueIngestion(deps.queues, { documentId: doc.id, run: doc.ingestion_run });
  return doc;
}

function deriveTitle(input: UploadInput, mediaType: MediaType): string {
  const explicit = input.title?.trim();
  if (explicit) return explicit.slice(0, 300);
  if (mediaType === 'text/markdown') {
    const heading = /^#[ \t]+(.+)$/m.exec(input.data.subarray(0, 4096).toString('utf8'))?.[1]?.trim();
    if (heading) return heading.slice(0, 300);
  }
  if (input.filename) {
    const base = path.basename(input.filename, path.extname(input.filename)).trim();
    if (base) return base.slice(0, 300);
  }
  return 'Untitled document';
}
