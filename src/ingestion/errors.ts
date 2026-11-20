/**
 * A failure that retrying cannot fix (bad input). The ingestion worker marks the document failed
 * immediately, without spending retries. Codes are part of the API (document.error.code).
 */
export type PermanentIngestionCode =
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_ENCODING'
  | 'EMPTY_DOCUMENT'
  | 'DOCUMENT_TOO_LARGE'
  | 'PDF_ENCRYPTED'
  | 'PDF_UNREADABLE';

export class PermanentIngestionError extends Error {
  constructor(
    readonly code: PermanentIngestionCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'PermanentIngestionError';
  }
}
