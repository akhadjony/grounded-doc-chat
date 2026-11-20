import { describe, expect, it } from 'vitest';
import { resolveMediaType } from '../../../src/ingestion/media-type.js';
import { decodeText, extractText } from '../../../src/ingestion/extract.js';
import { buildCanonicalText, normalizePdfPage, normalizeText } from '../../../src/ingestion/normalize.js';
import { safeBoundary, sentenceSpans } from '../../../src/ingestion/sentences.js';

const bytes = (s: string) => new TextEncoder().encode(s);

describe('resolveMediaType', () => {
  it('trusts PDF magic bytes over the name and declared type', () => {
    expect(resolveMediaType({ filename: 'notes.txt', declared: 'text/plain', head: bytes('%PDF-1.7') })).toBe(
      'application/pdf',
    );
  });

  it('uses the extension, then the declared MIME type', () => {
    expect(
      resolveMediaType({ filename: 'a.MD', declared: 'application/octet-stream', head: bytes('#') }),
    ).toBe('text/markdown');
    expect(resolveMediaType({ filename: 'a.txt', head: bytes('x') })).toBe('text/plain');
    expect(
      resolveMediaType({ filename: null, declared: 'text/markdown; charset=utf-8', head: bytes('x') }),
    ).toBe('text/markdown');
  });

  it('rejects types we cannot read', () => {
    expect(
      resolveMediaType({ filename: 'a.docx', declared: 'application/vnd.openxmlformats', head: bytes('PK') }),
    ).toBeNull();
    expect(resolveMediaType({ filename: 'photo', declared: 'image/png', head: bytes('\x89PNG') })).toBeNull();
  });
});

describe('decodeText', () => {
  it('decodes UTF-8 and drops a byte-order mark', () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('héllo')]))).toBe('héllo');
  });

  it('decodes UTF-16 when it has a byte-order mark', () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi ✓', 'utf16le')]);
    expect(decodeText(utf16)).toBe('hi ✓');
  });

  it('refuses invalid UTF-8 and binary content with a permanent error', () => {
    expect(() => decodeText(new Uint8Array([0x68, 0xc3, 0x28]))).toThrow(
      expect.objectContaining({ code: 'INVALID_ENCODING' }),
    );
    expect(() => decodeText(bytes('abc\u0000def'))).toThrow(
      expect.objectContaining({ code: 'INVALID_ENCODING' }),
    );
  });

  it('reports a corrupt PDF as unreadable', async () => {
    await expect(
      extractText(bytes('%PDF-1.4 this is not really a pdf'), 'application/pdf'),
    ).rejects.toMatchObject({
      code: 'PDF_UNREADABLE',
    });
  });
});

describe('normalizeText', () => {
  it('normalizes line endings, control characters, spaces and blank lines', () => {
    const raw = '﻿Title  \r\n\r\n\r\n\r\nBody text\u0007 with soft­hyphen\r\nend\t\n';
    expect(normalizeText(raw)).toBe('Title\n\nBody text with softhyphen\nend');
  });

  it('composes Unicode to NFC so equal-looking text is equal', () => {
    expect(normalizeText('é')).toBe('é');
  });

  it('repairs PDF line-break hyphenation and column spacing', () => {
    expect(normalizePdfPage('The hyphen-\nation   is   fixed.\nUpper-\nCase stays')).toBe(
      'The hyphenation is fixed.\nUpper-\nCase stays',
    );
  });
});

describe('buildCanonicalText', () => {
  it('joins PDF pages and records exact page spans, skipping empty pages', () => {
    const { content, pages } = buildCanonicalText({
      format: 'pdf',
      pages: ['First  page.', '   ', 'Third page.\n'],
    });
    expect(content).toBe('First page.\n\nThird page.');
    expect(pages).toEqual([
      { page: 1, start: 0, end: 11 },
      { page: 2, start: 11, end: 11 },
      { page: 3, start: 13, end: 24 },
    ]);
    expect(content.slice(pages![2]!.start, pages![2]!.end)).toBe('Third page.');
  });
});

describe('sentenceSpans', () => {
  it('splits sentences with offsets and keeps common abbreviations together', () => {
    const text = 'We use e.g. the router. Fig. 3 shows the result! Is it good? Yes.';
    const sentences = sentenceSpans(text).map((s) => text.slice(s.start, s.end));
    expect(sentences).toEqual(['We use e.g. the router.', 'Fig. 3 shows the result!', 'Is it good?', 'Yes.']);
  });

  it('does not end a sentence at a line break inside a paragraph (PDF lines), but does at a blank line', () => {
    const text = 'Models were trained on 8 NVIDIA\nA100 GPUs for 36 hours. We used\nAdamW.\n\nNew paragraph';
    expect(sentenceSpans(text).map((s) => text.slice(s.start, s.end))).toEqual([
      'Models were trained on 8 NVIDIA\nA100 GPUs for 36 hours.',
      'We used\nAdamW.',
      'New paragraph',
    ]);
  });

  it('works on a sub-range and trims whitespace', () => {
    const text = 'xxx   One.  Two.   yyy';
    expect(sentenceSpans(text, 3, 19).map((s) => text.slice(s.start, s.end))).toEqual(['One.', 'Two.']);
  });

  it('never cuts a surrogate pair in half', () => {
    const text = 'a😀b';
    expect(safeBoundary(text, 2)).toBe(1);
    expect(safeBoundary(text, 3)).toBe(3);
  });
});
