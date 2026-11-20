import type { DocumentRow } from '../db/documents.repo.js';
import type { ChunkRow } from '../db/chunks.repo.js';
import type { DocumentDto } from './schemas.js';

/** Row -> public representation. The only place where DB naming meets API naming. */
export function toDocumentDto(row: DocumentRow): DocumentDto {
  return {
    id: row.id,
    title: row.title,
    filename: row.filename,
    mediaType: row.media_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    status: row.status,
    error:
      row.status === 'failed' && row.error_code
        ? { code: row.error_code, message: row.error_message ?? '', retryable: row.error_retryable ?? false }
        : null,
    attempts: row.attempts,
    stats:
      row.status === 'ready'
        ? { characters: row.char_count ?? 0, pages: row.page_count, chunks: row.chunk_count ?? 0 }
        : null,
    embeddingModel: row.embedding_model,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    readyAt: row.ready_at?.toISOString() ?? null,
  };
}

export function toChunkDto(row: ChunkRow) {
  return {
    id: row.id,
    ordinal: row.ordinal,
    start: row.start_offset,
    end: row.end_offset,
    section: row.section_path,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    tokenEstimate: row.token_estimate,
    text: row.content,
  };
}
