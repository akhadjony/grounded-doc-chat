import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chunkDocument, type ChunkDraft, type ChunkOptions } from '../../../src/ingestion/chunker.js';
import { normalizeText } from '../../../src/ingestion/normalize.js';
import { detectSections } from '../../../src/ingestion/structure.js';
import type { TextFormat } from '../../../src/ingestion/extract.js';

const DEFAULTS: ChunkOptions = { targetChars: 1100, maxChars: 1600, overlapChars: 200 };
const paper = normalizeText(readFileSync(new URL('../../fixtures/sample-paper.md', import.meta.url), 'utf8'));

/** The invariants every chunking must satisfy, whatever the input. */
function expectValidChunks(content: string, chunks: ChunkDraft[], options: ChunkOptions): void {
  chunks.forEach((chunk, i) => {
    expect(chunk.ordinal).toBe(i);
    expect(content.slice(chunk.start, chunk.end)).toBe(chunk.content);
    expect(chunk.content.length).toBeLessThanOrEqual(options.maxChars);
    expect(chunk.content).toBe(chunk.content.trim());
    expect(chunk.content.length).toBeGreaterThan(0);
    // No lone surrogate at either edge (an emoji or math letter cut in half).
    expect(chunk.content.charCodeAt(0) >= 0xdc00 && chunk.content.charCodeAt(0) <= 0xdfff).toBe(false);
    const last = chunk.content.charCodeAt(chunk.content.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });
  // Every non-whitespace character of the document ends up in at least one chunk.
  const covered = new Uint8Array(content.length);
  for (const chunk of chunks) covered.fill(1, chunk.start, chunk.end);
  for (let i = 0; i < content.length; i++) {
    if (!/\s/.test(content[i]!) && !covered[i])
      throw new Error(`character ${i} (${content[i]}) is not in any chunk`);
  }
}

function chunkContaining(chunks: ChunkDraft[], needle: string): ChunkDraft {
  const chunk = chunks.find((c) => c.content.includes(needle));
  if (!chunk) throw new Error(`no chunk contains "${needle}"`);
  return chunk;
}

describe('detectSections', () => {
  it('builds heading breadcrumbs and treats a single top heading as the document title', () => {
    const sections = detectSections(paper, 'markdown');
    const paths = sections.map((s) => s.headingPath.join(' > '));
    expect(paths[0]).toBe('Tidal: Adaptive Sparse Attention for Long-Document Question Answering');
    expect(paths).toContain('3 Method > 3.2 Tidal Gates');
    expect(paths).toContain('4 Experimental Setup > 4.1 Datasets');
    expect(paths).not.toContain(expect.stringContaining('Tidal: Adaptive > 3 Method'));
  });

  it('ignores # lines inside fenced code and understands Setext headings', () => {
    // Two level-1 headings, so neither is treated as the document title.
    const text =
      'Intro\n\nOverview\n========\n\nBody\n\n```\n# not a heading\n```\n\nDetails\n-------\n\nMore\n\nAppendix\n========\n\nEnd';
    const sections = detectSections(text, 'markdown');
    expect(sections.map((s) => s.headingPath)).toEqual([
      [],
      ['Overview'],
      ['Overview', 'Details'],
      ['Appendix'],
    ]);
  });

  it('detects numbered, named and all-caps headings in text without markup', () => {
    const text = [
      'A Study of Things',
      '',
      'ABSTRACT',
      'We study things.',
      '1 Introduction',
      'Things matter. This line ends with a period.',
      '2.1 Data Collection',
      'We collected 5 things.',
      'References',
      '[1] Someone.',
    ].join('\n');
    const titles = detectSections(text, 'pdf').map((s) => s.headingPath.at(-1));
    expect(titles).toEqual([undefined, 'ABSTRACT', '1 Introduction', '2.1 Data Collection', 'References']);
    const nested = detectSections(text, 'pdf').find((s) => s.headingPath.at(-1) === '2.1 Data Collection');
    expect(nested?.headingPath).toEqual(['1 Introduction', '2.1 Data Collection']);
  });
});

describe('chunkDocument', () => {
  const chunks = chunkDocument(paper, 'markdown', null, DEFAULTS);

  it('satisfies the offset, size and coverage invariants on the sample paper', () => {
    expect(chunks.length).toBeGreaterThan(8);
    expectValidChunks(paper, chunks, DEFAULTS);
  });

  it('labels chunks with their section breadcrumb', () => {
    expect(chunkContaining(chunks, 'LongQA-Bench contains 12,400 questions').sectionPath).toEqual([
      '4 Experimental Setup',
      '4.1 Datasets',
    ]);
    expect(chunkContaining(chunks, 'evaluated only on English').sectionPath).toEqual(['6 Limitations']);
  });

  it('merges a heading without its own text into the next chunk', () => {
    const routing = chunkContaining(chunks, 'non-overlapping windows of 256 tokens');
    expect(routing.content.startsWith('## 3 Method')).toBe(true);
    expect(routing.sectionPath).toEqual(['3 Method', '3.1 Window Routing']);
    expect(chunks.some((c) => c.content.trim() === '## 3 Method')).toBe(false);
  });

  it('keeps a fenced code block with blank lines together', () => {
    const code = chunkContaining(chunks, 'local = local_attention(x)');
    expect(code.content).toContain('return g * routed + (1 - g) * local');
  });

  it('never mixes two sections in one chunk', () => {
    for (const chunk of chunks) {
      const headings = chunk.content.split('\n').filter((l) => /^#{2,3} /.test(l));
      // A chunk may start with merged headings, but no heading appears after body text.
      const firstBody = chunk.content.split('\n').findIndex((l) => l.trim() !== '' && !/^#{2,3} /.test(l));
      const lastHeading = chunk.content.split('\n').findLastIndex((l) => /^#{2,3} /.test(l));
      if (headings.length > 0) expect(lastHeading).toBeLessThan(firstBody);
    }
  });

  it('repeats trailing sentences of a long section at the start of the next chunk', () => {
    const long = Array.from(
      { length: 40 },
      (_, i) => `Sentence number ${i} talks about routing windows.`,
    ).join(' ');
    const result = chunkDocument(long, 'plain', null, { targetChars: 300, maxChars: 500, overlapChars: 120 });
    expect(result.length).toBeGreaterThan(3);
    for (let i = 1; i < result.length; i++) {
      expect(result[i]!.start).toBeLessThan(result[i - 1]!.end); // overlap
      expect(result[i]!.start).toBeGreaterThan(result[i - 1]!.start); // but progress
    }
    expectValidChunks(long, result, { targetChars: 300, maxChars: 500, overlapChars: 120 });
  });

  it('maps chunks to PDF pages', () => {
    const content = 'Page one text.\n\nPage two text.\n\nPage three text.';
    const pages = [
      { page: 1, start: 0, end: 14 },
      { page: 2, start: 16, end: 30 },
      { page: 3, start: 32, end: 48 },
    ];
    const result = chunkDocument(content, 'pdf', pages, { targetChars: 30, maxChars: 40, overlapChars: 0 });
    expect(result.map((c) => [c.content, c.pageStart, c.pageEnd])).toEqual([
      ['Page one text.\n\nPage two text.', 1, 2],
      ['Page three text.', 3, 3],
    ]);
  });

  it('splits an over-long word-free run without breaking surrogate pairs', () => {
    const content = '𝒪'.repeat(500); // 1000 UTF-16 code units, no whitespace
    const options = { targetChars: 200, maxChars: 301, overlapChars: 0 };
    expectValidChunks(content, chunkDocument(content, 'plain', null, options), options);
  });

  it('upholds the invariants on randomly generated documents', () => {
    const random = mulberry32(42);
    const formats: TextFormat[] = ['markdown', 'plain', 'pdf'];
    for (let run = 0; run < 60; run++) {
      const content = normalizeText(randomDocument(random));
      const options = {
        targetChars: 150 + Math.floor(random() * 900),
        maxChars: 0,
        overlapChars: Math.floor(random() * 120),
      };
      options.maxChars = options.targetChars + 50 + Math.floor(random() * 400);
      const format = formats[run % formats.length]!;
      expectValidChunks(content, chunkDocument(content, format, null, options), options);
    }
  });
});

function randomDocument(random: () => number): string {
  const words = [
    'routing',
    'attention',
    'window',
    'the',
    'model',
    'e.g.',
    'Fig.',
    '3.2',
    '😀',
    '𝒪(n)',
    'naïve',
    'x',
  ];
  const pick = () => words[Math.floor(random() * words.length)]!;
  const sentence = () => {
    const n = 1 + Math.floor(random() * 30);
    const body = Array.from({ length: n }, pick).join(random() < 0.05 ? '' : ' ');
    return body.charAt(0).toUpperCase() + body.slice(1) + (random() < 0.8 ? '.' : '');
  };
  const blocks: string[] = [];
  const count = 1 + Math.floor(random() * 25);
  for (let i = 0; i < count; i++) {
    const r = random();
    if (r < 0.15) blocks.push(`${'#'.repeat(1 + Math.floor(random() * 3))} ${sentence()}`);
    else if (r < 0.25) blocks.push(['```', sentence(), '', sentence(), '```'].join('\n'));
    else if (r < 0.35)
      blocks.push(Array.from({ length: 3 + Math.floor(random() * 8) }, () => `- ${sentence()}`).join('\n'));
    else
      blocks.push(
        Array.from({ length: 1 + Math.floor(random() * 12) }, sentence).join(random() < 0.3 ? '\n' : ' '),
      );
  }
  return blocks.join(random() < 0.5 ? '\n\n' : '\n\n\n');
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
