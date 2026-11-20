import type { MatchType } from '../db/messages.repo.js';
import type { Passage } from './types.js';

export interface QuoteClaim {
  passageIndex: number;
  quote: string;
  span?: { start: number; end: number };
}

export interface QuoteMatch {
  /** Offsets in the document's canonical text. */
  start: number;
  end: number;
  passage: Passage;
  matchType: MatchType;
}

const MIN_WORDS = 3;
const MIN_FUZZY_WORDS = 5;
const FUZZY_THRESHOLD = 0.9;

/**
 * Locates a quote the model claims to have taken from a passage. The returned offsets always point
 * into the stored document text, so the quote shown to users is the document's own text, never the
 * model's string. Strategies, from most to least trusted:
 *   1. the provider's native span (Claude citations), checked against the passage text;
 *   2. exact substring of the cited passage, then of any passage (models mislabel passages);
 *   3. match after folding case, whitespace, quotes, dashes and ligatures;
 *   4. strict word-level fuzzy match (>= 0.9) for quotes of 5+ words, e.g. one dropped word.
 * Returns null when the quote cannot be found: the caller drops it.
 */
export function verifyQuote(passages: Passage[], claim: QuoteClaim): QuoteMatch | null {
  const cited = passages.find((p) => p.index === claim.passageIndex);
  const ordered = cited ? [cited, ...passages.filter((p) => p !== cited)] : passages;

  if (cited && claim.span) {
    const native = matchNativeSpan(cited, claim);
    if (native) return native;
  }

  const quote = cleanQuote(claim.quote);
  if (wordCount(quote) < MIN_WORDS && !claim.span) return null;
  if (quote.length === 0) return null;

  for (const passage of ordered) {
    const at = passage.content.indexOf(quote);
    if (at >= 0) return located(passage, at, at + quote.length, 'exact');
  }

  const foldedQuote = fold(quote).text;
  if (foldedQuote.length === 0) return null;
  for (const passage of ordered) {
    const folded = fold(passage.content);
    const at = folded.text.indexOf(foldedQuote);
    if (at >= 0) {
      return located(passage, folded.starts[at]!, folded.ends[at + foldedQuote.length - 1]!, 'normalized');
    }
  }

  if (wordCount(quote) >= MIN_FUZZY_WORDS) {
    for (const passage of ordered) {
      const fuzzy = fuzzyFind(passage.content, quote);
      if (fuzzy) return located(passage, fuzzy.start, fuzzy.end, 'fuzzy');
    }
  }
  return null;
}

function matchNativeSpan(passage: Passage, claim: QuoteClaim): QuoteMatch | null {
  const { start, end } = claim.span!;
  if (start < 0 || end > passage.content.length || end <= start) return null;
  // Providers may count characters differently (code points vs UTF-16 units); only trust the span
  // when it reproduces the cited text, otherwise fall through to text search.
  if (passage.content.slice(start, end).trim() !== claim.quote.trim()) return null;
  const trimmed = trimRange(passage.content, start, end);
  return trimmed ? located(passage, trimmed.start, trimmed.end, 'exact') : null;
}

function located(passage: Passage, start: number, end: number, matchType: MatchType): QuoteMatch | null {
  const trimmed = trimRange(passage.content, start, end);
  if (!trimmed) return null;
  return { start: passage.start + trimmed.start, end: passage.start + trimmed.end, passage, matchType };
}

/** Removes wrapping quotation marks and ellipses; keeps the longest part of an elided quote. */
export function cleanQuote(raw: string): string {
  let quote = raw.trim();
  // Only strip quotation marks that wrap the whole quote: in '"uses 63% less" peak memory' the
  // leading mark is part of the quoted text.
  if (/^["'“”‘’«»]/.test(quote) && /["'“”‘’«»]$/.test(quote) && quote.length > 1) quote = quote.slice(1, -1);
  const parts = quote
    .split(/\s*(?:\.\.\.|…|\[\.\.\.\])\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1) quote = parts.reduce((a, b) => (b.length > a.length ? b : a));
  else quote = parts[0] ?? '';
  return quote.trim();
}

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
}

function trimRange(text: string, start: number, end: number): { start: number; end: number } | null {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s]!)) s++;
  while (e > s && /\s/.test(text[e - 1]!)) e--;
  return e > s ? { start: s, end: e } : null;
}

// --- Folding with an index map back to the original text -------------------------------------

const FOLDS: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '`': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  '″': '"',
  '«': '"',
  '»': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬀ: 'ff',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
  '…': '...',
};

interface Folded {
  text: string;
  /** For each folded character, the [start, end) range of the original character it came from. */
  starts: number[];
  ends: number[];
}

/** Lowercase, unify typographic variants, collapse whitespace; remember where each char came from. */
export function fold(input: string): Folded {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let pendingSpace = false;
  let index = 0;
  for (const char of input) {
    const start = index;
    index += char.length;
    if (/\s/.test(char)) {
      pendingSpace = text.length > 0;
      continue;
    }
    if (pendingSpace) {
      text += ' ';
      starts.push(start);
      ends.push(start);
      pendingSpace = false;
    }
    for (const out of (FOLDS[char] ?? char).toLowerCase()) {
      text += out;
      // One map entry per UTF-16 unit: an astral character (e.g. 𝒪) is two units of `text`.
      for (let unit = 0; unit < out.length; unit++) {
        starts.push(start);
        ends.push(index);
      }
    }
  }
  return { text, starts, ends };
}

interface Token {
  word: string;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    tokens.push({ word: match[0].toLowerCase(), start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}

/** Best window of the passage by word-level LCS similarity (2*LCS / (|window| + |quote|)). */
function fuzzyFind(passageText: string, quote: string): { start: number; end: number } | null {
  const passage = tokenize(passageText);
  const target = tokenize(quote).map((t) => t.word);
  const targetSet = new Set(target);
  const minLength = Math.max(1, Math.floor(target.length * 0.8));
  const maxLength = Math.ceil(target.length * 1.25);
  let best: { score: number; start: number; end: number } | null = null;

  for (let i = 0; i < passage.length; i++) {
    if (!targetSet.has(passage[i]!.word)) continue; // a window starting on a foreign word is never best
    for (let length = minLength; length <= maxLength && i + length <= passage.length; length++) {
      const window = passage.slice(i, i + length);
      const score =
        (2 *
          lcsLength(
            window.map((t) => t.word),
            target,
          )) /
        (length + target.length);
      if (!best || score > best.score) best = { score, start: window[0]!.start, end: window.at(-1)!.end };
    }
  }
  return best && best.score >= FUZZY_THRESHOLD ? { start: best.start, end: best.end } : null;
}

function lcsLength(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = x === b[j - 1] ? diagonal + 1 : Math.max(row[j]!, row[j - 1]!);
      diagonal = above;
    }
  }
  return row[b.length]!;
}
