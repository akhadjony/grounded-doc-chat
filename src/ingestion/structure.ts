import type { TextFormat } from './extract.js';

export interface Section {
  /** Heading breadcrumb, e.g. ["3 Method", "3.2 Training data"]. Empty for text before any heading. */
  headingPath: string[];
  /** Start of the heading line (0 for the preamble). */
  start: number;
  /** First offset after the heading line(s). */
  bodyStart: number;
  /** Exclusive end: the next heading's start, or the end of the text. */
  end: number;
}

interface Heading {
  level: number;
  title: string;
  start: number;
  end: number;
  isTitle?: boolean;
}

interface Line {
  start: number;
  end: number;
  text: string;
}

const ATX = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
export const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_OR_QUOTE = /^ {0,3}([-*+>]|\d+[.)])\s/;

// Heuristics for text without markup (PDF, plain text): numbered headings ("3.2 Training data"),
// the usual names of paper sections, and short all-caps lines.
const NUMBERED = /^(\d{1,2}(?:\.\d{1,2}){0,3})\.?[ \t]+(\p{Lu}.{0,78})$/u;
const KNOWN_SECTIONS =
  /^(abstract|introduction|background|related work|preliminaries|methods?|methodology|approach|experiments?|experimental setup|evaluation|results|results and discussion|discussion|analysis|ablations?|ablation stud(?:y|ies)|limitations|future work|conclusions?|acknowledge?ments|references|bibliography|appendix(?: [a-z])?)$/i;
const ALL_CAPS = /^\p{Lu}[\p{Lu}\d &\-/]{3,48}$/u;

/** Splits the canonical text into sections using the headings it contains. */
export function detectSections(content: string, format: TextFormat): Section[] {
  const lines = splitLines(content);
  const headings =
    format === 'markdown'
      ? markdownHeadings(lines)
      : [...markdownHeadings(lines, true), ...plainHeadings(lines)];
  headings.sort((a, b) => a.start - b.start);
  markDocumentTitle(headings, format);

  const sections: Section[] = [];
  const firstStart = headings[0]?.start ?? content.length;
  if (firstStart > 0 || headings.length === 0) {
    sections.push({ headingPath: [], start: 0, bodyStart: 0, end: firstStart });
  }

  const stack: { level: number; title: string }[] = [];
  headings.forEach((heading, index) => {
    let path: string[];
    if (heading.isTitle) {
      path = [heading.title];
    } else {
      while (stack.length > 0 && stack.at(-1)!.level >= heading.level) stack.pop();
      stack.push({ level: heading.level, title: heading.title });
      path = stack.map((s) => s.title);
    }
    const end = headings[index + 1]?.start ?? content.length;
    sections.push({
      headingPath: path,
      start: heading.start,
      bodyStart: Math.min(heading.end + 1, end),
      end,
    });
  });
  return sections;
}

function splitLines(content: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (;;) {
    const newline = content.indexOf('\n', start);
    const end = newline === -1 ? content.length : newline;
    lines.push({ start, end, text: content.slice(start, end) });
    if (newline === -1) return lines;
    start = newline + 1;
  }
}

function markdownHeadings(lines: Line[], atxOnly = false): Heading[] {
  const headings: Heading[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = FENCE.exec(line.text);
    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      continue;
    }

    const atx = ATX.exec(line.text);
    if (atx) {
      const title = cleanTitle(atx[2]!);
      if (title) headings.push({ level: atx[1]!.length, title, start: line.start, end: line.end });
      continue;
    }
    if (atxOnly) continue;

    const next = lines[i + 1];
    const previousBlank = i === 0 || lines[i - 1]!.text.trim() === '';
    if (next && previousBlank && line.text.trim() !== '' && !LIST_OR_QUOTE.test(line.text)) {
      const underline = SETEXT_UNDERLINE.exec(next.text);
      if (underline) {
        const title = cleanTitle(line.text);
        if (title) {
          headings.push({
            level: underline[1]!.startsWith('=') ? 1 : 2,
            title,
            start: line.start,
            end: next.end,
          });
          i++;
        }
      }
    }
  }
  return headings;
}

function plainHeadings(lines: Line[]): Heading[] {
  const headings: Heading[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    if (text.length < 4 || text.length > 80 || /[.,;:]$/.test(text) || text.startsWith('#')) continue;
    const start = line.start + line.text.indexOf(text);

    const numbered = NUMBERED.exec(text);
    if (numbered) {
      const title = numbered[2]!;
      const words = title.split(/\s+/).length;
      if (words <= 10 && !/^\d+$/.test(title)) {
        headings.push({ level: numbered[1]!.split('.').length, title: text, start, end: line.end });
      }
      continue;
    }
    if (KNOWN_SECTIONS.test(text) || (ALL_CAPS.test(text) && text.split(/\s+/).length <= 6)) {
      headings.push({ level: 1, title: text, start, end: line.end });
    }
  }
  return headings;
}

/**
 * In Markdown, a single level-1 heading at the top is the document title. Keeping it out of every
 * breadcrumb makes section paths readable ("3 Method > 3.2 Data" instead of "Paper title > ...").
 */
function markDocumentTitle(headings: Heading[], format: TextFormat): void {
  if (format !== 'markdown') return;
  const first = headings[0];
  const levelOnes = headings.filter((h) => h.level === 1);
  if (first && first.level === 1 && levelOnes.length === 1) first.isTitle = true;
}

function cleanTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^[*_`]+|[*_`]+$/g, '')
    .replace(/:$/, '')
    .trim()
    .slice(0, 200);
}
