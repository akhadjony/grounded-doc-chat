export interface Span {
  start: number;
  end: number;
}

// ICU sentence rules via the platform: handles "e.g. the", "Fig. 3 shows", decimals, quotes,
// and returns indices, which is exactly what offset-preserving chunking needs.
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/**
 * Sentence spans inside text[start, end), with surrounding whitespace trimmed off each span.
 * Unicode sentence rules treat every line feed as a hard break, but PDF text has one at the end of
 * every visual line. Single line feeds are therefore shown to the segmenter as spaces (same length,
 * so offsets are unchanged); blank lines still end a paragraph.
 */
export function sentenceSpans(text: string, start = 0, end = text.length): Span[] {
  const slice = text.slice(start, end).replace(/(?<!\n)\n(?!\n)/g, ' ');
  const spans: Span[] = [];
  for (const { segment, index } of segmenter.segment(slice)) {
    const trimmed = trimSpan(slice, index, index + segment.length);
    if (trimmed) spans.push({ start: start + trimmed.start, end: start + trimmed.end });
  }
  return spans;
}

/** Shrinks [start, end) so it neither starts nor ends with whitespace; null if nothing is left. */
export function trimSpan(text: string, start: number, end: number): Span | null {
  let s = start;
  let e = end;
  while (s < e && isWhitespace(text.charCodeAt(s))) s++;
  while (e > s && isWhitespace(text.charCodeAt(e - 1))) e--;
  return e > s ? { start: s, end: e } : null;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/** Moves a cut position off the middle of a UTF-16 surrogate pair (emoji, math letters). */
export function safeBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const before = text.charCodeAt(index - 1);
  return before >= 0xd800 && before <= 0xdbff ? index - 1 : index;
}
