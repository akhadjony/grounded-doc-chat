import { extractText as extractPdfText, getDocumentProxy } from 'unpdf';
import type { MediaType } from '../db/documents.repo.js';
import { PermanentIngestionError } from './errors.js';

export type TextFormat = 'markdown' | 'plain' | 'pdf';

export type Extracted = { format: 'markdown' | 'plain'; text: string } | { format: 'pdf'; pages: string[] };

/** Turns uploaded bytes into raw text (per page for PDFs). Normalization happens afterwards. */
export async function extractText(data: Uint8Array, mediaType: MediaType): Promise<Extracted> {
  switch (mediaType) {
    case 'text/markdown':
      return { format: 'markdown', text: decodeText(data) };
    case 'text/plain':
      return { format: 'plain', text: decodeText(data) };
    case 'application/pdf':
      return { format: 'pdf', pages: await extractPdfPages(data) };
  }
}

/** Strict UTF-8 (or UTF-16 with a BOM). Invalid bytes are a permanent failure, not mojibake. */
export function decodeText(data: Uint8Array): string {
  let encoding = 'utf-8';
  if (data[0] === 0xff && data[1] === 0xfe) encoding = 'utf-16le';
  else if (data[0] === 0xfe && data[1] === 0xff) encoding = 'utf-16be';

  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(data);
  } catch (error) {
    throw new PermanentIngestionError(
      'INVALID_ENCODING',
      'The file is not valid UTF-8 text. Save it as UTF-8 or upload a PDF.',
      { cause: error },
    );
  }
  if (text.includes('\u0000')) {
    throw new PermanentIngestionError('INVALID_ENCODING', 'The file looks binary, not like text.');
  }
  return text;
}

async function extractPdfPages(data: Uint8Array): Promise<string[]> {
  try {
    // Copy: PDF.js may transfer (detach) the buffer it is given.
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractPdfText(pdf, { mergePages: false });
    return text;
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'PasswordException') {
      throw new PermanentIngestionError('PDF_ENCRYPTED', 'The PDF is password-protected.', { cause: error });
    }
    throw new PermanentIngestionError('PDF_UNREADABLE', 'The PDF could not be parsed.', { cause: error });
  }
}
