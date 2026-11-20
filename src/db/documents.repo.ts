import { Errors } from '../errors.js';
import type { Queryable } from './pool.js';

export type DocumentStatus = 'queued' | 'processing' | 'ready' | 'failed';
export type MediaType = 'text/plain' | 'text/markdown' | 'application/pdf';

/** Document metadata. `content` and `pages` are loaded separately because they can be large. */
export interface DocumentRow {
  id: string;
  owner_id: string;
  title: string;
  filename: string | null;
  media_type: MediaType;
  size_bytes: number;
  sha256: string;
  status: DocumentStatus;
  error_code: string | null;
  error_message: string | null;
  error_retryable: boolean | null;
  attempts: number;
  ingestion_run: number;
  char_count: number | null;
  page_count: number | null;
  chunk_count: number | null;
  embedding_model: string | null;
  created_at: Date;
  updated_at: Date;
  processing_started_at: Date | null;
  ready_at: Date | null;
}

/** Character range of one PDF page inside the canonical text. Pages are 1-based. */
export interface PageSpan {
  page: number;
  start: number;
  end: number;
}

export interface DocumentContent {
  content: string;
  pages: PageSpan[] | null;
}

const COLUMNS = `id, owner_id, title, filename, media_type, size_bytes, sha256, status, error_code,
  error_message, error_retryable, attempts, ingestion_run, char_count, page_count, chunk_count,
  embedding_model, created_at, updated_at, processing_started_at, ready_at`;

export interface NewDocument {
  ownerId: string;
  title: string;
  filename: string | null;
  mediaType: MediaType;
  sizeBytes: number;
  sha256: string;
}

/** Inserts the document and its original bytes. Call inside a transaction. */
export async function insertDocument(db: Queryable, doc: NewDocument, data: Buffer): Promise<DocumentRow> {
  const { rows } = await db.query<DocumentRow>(
    `INSERT INTO documents (owner_id, title, filename, media_type, size_bytes, sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${COLUMNS}`,
    [doc.ownerId, doc.title, doc.filename, doc.mediaType, doc.sizeBytes, doc.sha256],
  );
  const row = rows[0]!;
  await db.query('INSERT INTO document_sources (document_id, data) VALUES ($1, $2)', [row.id, data]);
  return row;
}

export async function findDocument(db: Queryable, ownerId: string, id: string): Promise<DocumentRow | null> {
  const { rows } = await db.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents WHERE id = $1 AND owner_id = $2`,
    [id, ownerId],
  );
  return rows[0] ?? null;
}

/** For workers, which act on behalf of whoever owns the job's document. */
export async function findDocumentForWorker(db: Queryable, id: string): Promise<DocumentRow | null> {
  const { rows } = await db.query<DocumentRow>(`SELECT ${COLUMNS} FROM documents WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export async function listDocuments(
  db: Queryable,
  ownerId: string,
  options: { limit: number; cursor?: string | undefined },
): Promise<Page<DocumentRow>> {
  const after = options.cursor ? decodeCursor(options.cursor) : null;
  if (options.cursor && !after) throw Errors.validation('Invalid pagination cursor');
  const { rows } = await db.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents
     WHERE owner_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $4`,
    [ownerId, after?.createdAt ?? null, after?.id ?? null, options.limit + 1],
  );
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > options.limit && last ? encodeCursor(last.created_at, last.id) : null,
  };
}

export async function getDocumentContent(
  db: Queryable,
  ownerId: string,
  id: string,
): Promise<DocumentContent | null> {
  const { rows } = await db.query<{ content: string | null; pages: PageSpan[] | null }>(
    `SELECT content, pages FROM documents WHERE id = $1 AND owner_id = $2`,
    [id, ownerId],
  );
  const row = rows[0];
  return row?.content == null ? null : { content: row.content, pages: row.pages };
}

/** Canonical text for workers (answer generation and quote verification). */
export async function getDocumentContentForWorker(
  db: Queryable,
  id: string,
): Promise<DocumentContent | null> {
  const { rows } = await db.query<{ content: string | null; pages: PageSpan[] | null }>(
    `SELECT content, pages FROM documents WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  return row?.content == null ? null : { content: row.content, pages: row.pages };
}

export async function getDocumentSource(db: Queryable, id: string): Promise<Buffer | null> {
  const { rows } = await db.query<{ data: Buffer }>(
    'SELECT data FROM document_sources WHERE document_id = $1',
    [id],
  );
  return rows[0]?.data ?? null;
}

/**
 * Moves a document of the given ingestion run into `processing` and counts the attempt.
 * Returns null when there is nothing to do: deleted, already ready/failed, or superseded by a
 * newer run. This is what makes replayed or duplicated jobs harmless.
 */
export async function claimDocumentForProcessing(
  db: Queryable,
  id: string,
  run: number,
): Promise<DocumentRow | null> {
  const { rows } = await db.query<DocumentRow>(
    `UPDATE documents
     SET status = 'processing', attempts = attempts + 1, updated_at = now(),
         processing_started_at = COALESCE(processing_started_at, now())
     WHERE id = $1 AND ingestion_run = $2 AND status IN ('queued', 'processing')
     RETURNING ${COLUMNS}`,
    [id, run],
  );
  return rows[0] ?? null;
}

export interface ReadyUpdate {
  content: string;
  pages: PageSpan[] | null;
  chunkCount: number;
  embeddingModel: string | null;
}

export async function markDocumentReady(
  db: Queryable,
  id: string,
  run: number,
  update: ReadyUpdate,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE documents
     SET status = 'ready', content = $3, char_count = $4, pages = $5, page_count = $6, chunk_count = $7,
         embedding_model = $8, error_code = NULL, error_message = NULL, error_retryable = NULL,
         ready_at = now(), updated_at = now()
     WHERE id = $1 AND ingestion_run = $2 AND status = 'processing'`,
    [
      id,
      run,
      update.content,
      update.content.length,
      update.pages ? JSON.stringify(update.pages) : null,
      update.pages?.length ?? null,
      update.chunkCount,
      update.embeddingModel,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export interface FailureUpdate {
  code: string;
  message: string;
  retryable: boolean;
}

export async function markDocumentFailed(
  db: Queryable,
  id: string,
  run: number,
  failure: FailureUpdate,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE documents
     SET status = 'failed', error_code = $3, error_message = $4, error_retryable = $5, updated_at = now()
     WHERE id = $1 AND ingestion_run = $2 AND status IN ('queued', 'processing')`,
    [id, run, failure.code, failure.message, failure.retryable],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Records a transient failure that will be retried, keeping the document in `processing`. */
export async function recordDocumentRetry(
  db: Queryable,
  id: string,
  run: number,
  message: string,
): Promise<void> {
  await db.query(
    `UPDATE documents SET error_message = $3, updated_at = now()
     WHERE id = $1 AND ingestion_run = $2 AND status = 'processing'`,
    [id, run, message],
  );
}

/** failed → queued with a new ingestion run. Returns null unless the document is failed. */
export async function requeueFailedDocument(
  db: Queryable,
  ownerId: string,
  id: string,
): Promise<DocumentRow | null> {
  const { rows } = await db.query<DocumentRow>(
    `UPDATE documents
     SET status = 'queued', ingestion_run = ingestion_run + 1, attempts = 0, error_code = NULL,
         error_message = NULL, error_retryable = NULL, processing_started_at = NULL, updated_at = now()
     WHERE id = $1 AND owner_id = $2 AND status = 'failed'
     RETURNING ${COLUMNS}`,
    [id, ownerId],
  );
  return rows[0] ?? null;
}

export async function deleteDocument(db: Queryable, ownerId: string, id: string): Promise<boolean> {
  const result = await db.query('DELETE FROM documents WHERE id = $1 AND owner_id = $2', [id, ownerId]);
  return (result.rowCount ?? 0) > 0;
}

/** Documents whose job may have been lost: queued for too long, or processing without progress. */
export async function findStaleDocuments(
  db: Queryable,
  options: { queuedBefore: Date; processingBefore: Date; limit: number },
): Promise<DocumentRow[]> {
  const { rows } = await db.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents
     WHERE (status = 'queued' AND updated_at < $1) OR (status = 'processing' AND updated_at < $2)
     ORDER BY updated_at
     LIMIT $3`,
    [options.queuedBefore, options.processingBefore, options.limit],
  );
  return rows;
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  const [createdAt, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt)) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { createdAt, id };
}
