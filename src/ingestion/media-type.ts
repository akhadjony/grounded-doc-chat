import path from 'node:path';
import type { MediaType } from '../db/documents.repo.js';

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd']);
const TEXT_EXTENSIONS = new Set(['.txt', '.text']);

/**
 * Decides how to read an upload. Content sniffing wins for PDFs (magic bytes), then the file
 * extension, then the declared MIME type. Returns null for anything we don't support, which the
 * API reports as 415 before any work is queued.
 */
export function resolveMediaType(input: {
  filename?: string | null;
  declared?: string | null;
  head: Uint8Array;
}): MediaType | null {
  if (isPdf(input.head)) return 'application/pdf';

  const ext = input.filename ? path.extname(input.filename).toLowerCase() : '';
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'text/markdown';
  if (TEXT_EXTENSIONS.has(ext)) return 'text/plain';
  if (ext === '.pdf') return 'application/pdf'; // no magic bytes: will fail as PDF_UNREADABLE

  const mime = input.declared?.split(';')[0]?.trim().toLowerCase();
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'text/markdown';
  if (mime === 'text/plain') return 'text/plain';
  if (mime === 'application/pdf') return 'application/pdf';
  return null;
}

function isPdf(head: Uint8Array): boolean {
  // "%PDF-"
  return (
    head.length >= 5 &&
    head[0] === 0x25 &&
    head[1] === 0x50 &&
    head[2] === 0x44 &&
    head[3] === 0x46 &&
    head[4] === 0x2d
  );
}
