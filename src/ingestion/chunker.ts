import type { PageSpan } from '../db/documents.repo.js';
import type { TextFormat } from './extract.js';
import { safeBoundary, sentenceSpans, trimSpan, type Span } from './sentences.js';
import { detectSections, FENCE } from './structure.js';

export interface ChunkOptions {
  /** Units are packed into a chunk until it would exceed this many characters. */
  targetChars: number;
  /** Hard ceiling. A single unit (sentence, code line) longer than this is split on whitespace. */
  maxChars: number;
  /** Trailing sentences (at most two) of a chunk repeated at the start of the next one. */
  overlapChars: number;
}

export interface ChunkDraft {
  ordinal: number;
  start: number;
  end: number;
  /** Always `content.slice(start, end)`: the invariant every quote offset relies on. */
  content: string;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  tokenEstimate: number;
}

type Block = Span & { kind: 'prose' | 'lines' };

/**
 * Structure-aware chunking: sections from headings, then paragraphs, then sentences, packed up to
 * `targetChars` without crossing a section boundary, with sentence overlap between neighbours.
 * See docs/DESIGN.md §8 for the reasoning behind the sizes.
 */
export function chunkDocument(
  content: string,
  format: TextFormat,
  pages: PageSpan[] | null,
  options: ChunkOptions,
): ChunkDraft[] {
  const spans: (Span & { sectionPath: string[] })[] = [];
  let carryStart: number | null = null;
  let lastPath: string[] = [];

  for (const section of detectSections(content, format)) {
    lastPath = section.headingPath;
    const body = trimSpan(content, section.bodyStart, section.end);
    if (!body) {
      // A heading with no text of its own ("## 3 Method" directly followed by "### 3.1 ...") is
      // merged into the next chunk instead of becoming a chunk that only contains a heading.
      if (section.headingPath.length > 0) carryStart ??= section.start;
      continue;
    }
    const region = trimSpan(content, carryStart ?? section.start, section.end)!;
    carryStart = null;
    for (const span of pack(content, splitUnits(content, region, format, options), options)) {
      spans.push({ ...span, sectionPath: section.headingPath });
    }
  }
  if (carryStart !== null) {
    const tail = trimSpan(content, carryStart, content.length);
    if (tail) spans.push({ ...tail, sectionPath: lastPath });
  }

  return spans.map((span, ordinal) => ({
    ordinal,
    start: span.start,
    end: span.end,
    content: content.slice(span.start, span.end),
    sectionPath: span.sectionPath,
    ...pageRange(pages, span.start, span.end),
    tokenEstimate: Math.ceil((span.end - span.start) / 4),
  }));
}

/** Units are the smallest pieces we never split further: paragraphs, else sentences or lines. */
function splitUnits(content: string, region: Span, format: TextFormat, options: ChunkOptions): Span[] {
  const units: Span[] = [];
  for (const block of splitBlocks(content, region, format)) {
    if (block.end - block.start <= options.targetChars) {
      units.push(block);
      continue;
    }
    const pieces =
      block.kind === 'lines' ? lineSpans(content, block) : sentenceSpans(content, block.start, block.end);
    for (const piece of pieces) {
      if (piece.end - piece.start <= options.maxChars) units.push(piece);
      else units.push(...hardSplit(content, piece, options.maxChars));
    }
  }
  return units;
}

/** Blocks are separated by blank lines; a fenced code block is one block even with blank lines inside. */
function splitBlocks(content: string, region: Span, format: TextFormat): Block[] {
  const blocks: Block[] = [];
  let blockStart: number | null = null;
  let lastNonBlankEnd = region.start;
  let fence: string | null = null;
  let codeBlock = false;

  const close = (end: number): void => {
    if (blockStart === null) return;
    const span = trimSpan(content, blockStart, end);
    if (span) blocks.push({ ...span, kind: codeBlock || looksLikeLines(content, span) ? 'lines' : 'prose' });
    blockStart = null;
    codeBlock = false;
  };

  let pos = region.start;
  while (pos < region.end) {
    const newline = content.indexOf('\n', pos);
    const lineEnd = newline === -1 || newline > region.end ? region.end : newline;
    const line = content.slice(pos, lineEnd);
    const fenceMatch = format === 'markdown' ? FENCE.exec(line) : null;

    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) {
        fence = null;
        close(lineEnd);
      }
    } else if (fenceMatch) {
      close(lastNonBlankEnd);
      blockStart = pos;
      codeBlock = true;
      fence = fenceMatch[1]!;
    } else if (line.trim() === '') {
      close(lastNonBlankEnd);
    } else if (blockStart === null) {
      blockStart = pos;
    }
    if (line.trim() !== '') lastNonBlankEnd = lineEnd;
    pos = lineEnd + 1;
  }
  close(region.end);
  return blocks;
}

/** Lists, tables and quotes are split per line rather than per (non-existent) sentence. */
function looksLikeLines(content: string, span: Span): boolean {
  const lines = content.slice(span.start, span.end).split('\n');
  if (lines.length < 2) return false;
  const structured = lines.filter((l) => /^\s*([-*+>|]|\d+[.)])/.test(l)).length;
  return structured / lines.length >= 0.5;
}

function lineSpans(content: string, block: Span): Span[] {
  const spans: Span[] = [];
  let pos = block.start;
  while (pos < block.end) {
    const newline = content.indexOf('\n', pos);
    const end = newline === -1 || newline > block.end ? block.end : newline;
    const span = trimSpan(content, pos, end);
    if (span) spans.push(span);
    pos = end + 1;
  }
  return spans;
}

/** Last resort for a unit longer than maxChars: cut at the last whitespace before the limit. */
function hardSplit(content: string, span: Span, maxChars: number): Span[] {
  const parts: Span[] = [];
  let start = span.start;
  while (span.end - start > maxChars) {
    let cut = start + maxChars;
    while (cut > start && !/\s/.test(content[cut - 1]!)) cut--;
    if (cut <= start) cut = safeBoundary(content, start + maxChars);
    const piece = trimSpan(content, start, cut);
    if (piece) parts.push(piece);
    start = cut;
  }
  const tail = trimSpan(content, start, span.end);
  if (tail) parts.push(tail);
  return parts;
}

function pack(content: string, units: Span[], options: ChunkOptions): Span[] {
  const chunks: Span[] = [];
  let current: Span | null = null;
  for (const unit of units) {
    if (current === null) {
      current = { ...unit };
    } else if (unit.end - current.start <= options.targetChars) {
      current.end = unit.end;
    } else {
      chunks.push(current);
      current = { start: overlapStart(content, current, unit, options) ?? unit.start, end: unit.end };
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Start of the trailing sentences (max two, max overlapChars) of `previous` to repeat in the next chunk. */
function overlapStart(content: string, previous: Span, next: Span, options: ChunkOptions): number | null {
  if (options.overlapChars <= 0) return null;
  const sentences = sentenceSpans(content, previous.start, previous.end);
  let start: number | null = null;
  for (let i = sentences.length - 1, taken = 0; i >= 0 && taken < 2; i--, taken++) {
    const sentence = sentences[i]!;
    if (sentence.start <= previous.start) break; // would repeat the whole previous chunk
    if (previous.end - sentence.start > options.overlapChars) break;
    if (next.end - sentence.start > options.maxChars) break;
    start = sentence.start;
  }
  return start;
}

function pageRange(
  pages: PageSpan[] | null,
  start: number,
  end: number,
): { pageStart: number | null; pageEnd: number | null } {
  let pageStart: number | null = null;
  let pageEnd: number | null = null;
  for (const page of pages ?? []) {
    if (page.end > page.start && page.start < end && page.end > start) {
      pageStart ??= page.page;
      pageEnd = page.page;
    }
  }
  return { pageStart, pageEnd };
}
