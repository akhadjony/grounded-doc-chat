import { sentenceSpans, trimSpan, type Span } from '../ingestion/sentences.js';
import type { Passage } from './types.js';

const MARKDOWN_HEADING = /^\s{0,3}#{1,6}\s/;
const SETEXT_UNDERLINE = /^\s{0,3}(=+|-+)\s*$/;
const TABLE_ROW = /^\s*\|/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * The smallest pieces of a passage that can be cited, as spans relative to `passage.content`:
 * sentences of prose, single table rows and single code lines. Heading lines are never citable:
 * they are structure, not evidence (the citation's section breadcrumb already says where a quote
 * is), and a table without sentence punctuation must not become one giant "sentence".
 *
 * Used for providers that cite whole blocks we give them (Claude custom-content documents), so
 * quotes are exactly the evidence. Units are ordered, disjoint, trimmed and non-empty.
 */
export function citableUnits(passage: Pick<Passage, 'content' | 'sectionPath'>): Span[] {
  const text = passage.content;
  const headingTitles = new Set(passage.sectionPath.map((title) => title.trim()));
  const units: Span[] = [];
  let paragraphStart: number | null = null;
  let paragraphEnd = 0;
  let inFence = false;

  const flushParagraph = (): void => {
    if (paragraphStart === null) return;
    for (const sentence of sentenceSpans(text, paragraphStart, paragraphEnd)) units.push(sentence);
    paragraphStart = null;
  };

  let pos = 0;
  while (pos <= text.length) {
    const newline = text.indexOf('\n', pos);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(pos, end);
    const trimmed = line.trim();

    if (FENCE.test(line)) {
      flushParagraph();
      inFence = !inFence; // fence markers themselves are not evidence
    } else if (inFence) {
      const span = trimSpan(text, pos, end);
      if (span) units.push(span); // code: one unit per line
    } else if (
      trimmed === '' ||
      MARKDOWN_HEADING.test(line) ||
      SETEXT_UNDERLINE.test(line) ||
      headingTitles.has(trimmed) ||
      TABLE_SEPARATOR.test(line)
    ) {
      flushParagraph(); // blank lines and headings end a paragraph and are not citable
    } else if (TABLE_ROW.test(line)) {
      flushParagraph();
      const span = trimSpan(text, pos, end);
      if (span) units.push(span);
    } else {
      paragraphStart ??= pos;
      paragraphEnd = end;
    }

    if (newline === -1) break;
    pos = newline + 1;
  }
  flushParagraph();

  if (units.length === 0) {
    // A passage with nothing but headings: still citable as a whole rather than not at all.
    const whole = trimSpan(text, 0, text.length);
    return whole ? [whole] : [];
  }
  return units;
}
