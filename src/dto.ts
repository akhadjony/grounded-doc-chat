import type { DocumentRow } from './db/documents.repo.js';
import type { ChunkRow } from './db/chunks.repo.js';
import type { ChatRow } from './db/chats.repo.js';
import type { CitationRow, MessageRow } from './db/messages.repo.js';
import type { VerifiedCitation } from './answering/types.js';
import type { ChatDto, CitationDto, DocumentDto, MessageDto } from './api/schemas.js';

/**
 * Row -> public representation (the API contract in docs/INTEGRATION.md). Used by the HTTP routes and
 * by the answer worker for SSE payloads, so a streamed `done` event and GET /v1/messages/:id agree.
 */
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

export function toChatDto(row: ChatRow): ChatDto {
  return {
    id: row.id,
    documentId: row.document_id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toCitationDto(citation: CitationRow | VerifiedCitation): CitationDto {
  if ('message_id' in citation) {
    return {
      marker: citation.marker,
      quote: citation.quote,
      start: citation.start_offset,
      end: citation.end_offset,
      chunkId: citation.chunk_id,
      section: citation.section_path,
      pageStart: citation.page_start,
      pageEnd: citation.page_end,
      matchType: citation.match_type,
    };
  }
  return {
    marker: citation.marker,
    quote: citation.quote,
    start: citation.start,
    end: citation.end,
    chunkId: citation.chunkId,
    section: citation.sectionPath,
    pageStart: citation.pageStart,
    pageEnd: citation.pageEnd,
    matchType: citation.matchType,
  };
}

export function toMessageDto(row: MessageRow, citations: CitationRow[] = []): MessageDto {
  const isAnswer = row.role === 'assistant';
  return {
    id: row.id,
    chatId: row.chat_id,
    role: row.role,
    status: row.status,
    content: row.content,
    answerStatus: row.answer_status,
    citations: citations.map(toCitationDto),
    error: row.error_code
      ? { code: row.error_code, message: row.error_message ?? '', retryable: row.error_retryable ?? false }
      : null,
    meta:
      isAnswer && row.status === 'complete'
        ? {
            provider: row.provider,
            model: row.model,
            retrievalQuery: row.retrieval_query,
            droppedQuotes: row.dropped_quotes,
            usage: row.usage,
          }
        : null,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}
