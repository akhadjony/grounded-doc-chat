import type { PageSpan } from '../db/documents.repo.js';
import type { Extracted } from './extract.js';

/**
 * Produces the canonical text that every offset in the system refers to. Normalizing once, before
 * chunking, means offsets never need to be translated between representations.
 */
export function buildCanonicalText(extracted: Extracted): { content: string; pages: PageSpan[] | null } {
  if (extracted.format !== 'pdf') return { content: normalizeText(extracted.text), pages: null };

  let content = '';
  const pages: PageSpan[] = [];
  extracted.pages.forEach((raw, index) => {
    const text = normalizePdfPage(raw);
    if (text.length === 0) {
      pages.push({ page: index + 1, start: content.length, end: content.length });
      return;
    }
    if (content.length > 0) content += '\n\n';
    const start = content.length;
    content += text;
    pages.push({ page: index + 1, start, end: content.length });
  });
  return { content, pages };
}

// Control characters except tab and newline, zero-width space, BOM and soft hyphen. Built from
// escaped strings so the source never contains the invisible characters themselves.
const INVISIBLE_CHARACTERS = new RegExp(
  // eslint-disable-next-line no-control-regex -- removing control characters is the purpose
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F\\u200B\\uFEFF\\u00AD]',
  'g',
);
const NO_BREAK_SPACE = new RegExp('\\u00A0', 'g');

export function normalizeText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_CHARACTERS, '')
    .replace(NO_BREAK_SPACE, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * PDF text extraction adds artefacts that plain text doesn't have: words hyphenated across line
 * breaks and runs of spaces from column layout. Hyphens are joined only between two lowercase
 * letters ("hyphen-\nation" -> "hyphenation"), which is right for prose and occasionally wrong for
 * compounds split exactly at the line end; quotes stay consistent either way because they are
 * taken from this same text.
 */
export function normalizePdfPage(raw: string): string {
  return normalizeText(raw)
    .replace(/(\p{Ll})-\n(\p{Ll})/gu, '$1$2')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
