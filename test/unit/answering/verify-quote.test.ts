import { describe, expect, it } from 'vitest';
import { cleanQuote, fold, verifyQuote } from '../../../src/answering/verify-quote.js';
import { DOCUMENT, passages } from './fixtures.js';

const verify = (passageIndex: number, quote: string, span?: { start: number; end: number }) =>
  verifyQuote(passages(), { passageIndex, quote, ...(span ? { span } : {}) });

/** The invariant the API promises: the quote is the document's text at those offsets. */
function textAt(match: { start: number; end: number } | null): string | null {
  return match ? DOCUMENT.slice(match.start, match.end) : null;
}

describe('verifyQuote', () => {
  it('finds an exact quote in the cited passage', () => {
    const match = verify(1, 'trained on 8 NVIDIA A100 GPUs for 36 hours');
    expect(match).toMatchObject({ matchType: 'exact', passage: { index: 1 } });
    expect(textAt(match)).toBe('trained on 8 NVIDIA A100 GPUs for 36 hours');
  });

  it('finds a quote when the model cites the wrong passage number', () => {
    const match = verify(3, 'trained on 8 NVIDIA A100 GPUs');
    expect(match).toMatchObject({ matchType: 'exact', passage: { index: 1 } });
  });

  it("matches straight quotes, hyphens, case and spacing against the document's typography", () => {
    const match = verify(3, 'tidal "uses 63% less"   peak memory - a large saving - than dense attention');
    expect(match).toMatchObject({ matchType: 'normalized' });
    // The returned text is the document's own, with curly quotes and em dashes.
    expect(textAt(match)).toBe('Tidal “uses 63% less” peak memory — a large saving — than dense attention');
  });

  it('maps ligatures and astral characters back to exact UTF-16 offsets', () => {
    expect(textAt(verify(2, 'We fine-tune every layer'))).toBe('We ﬁne-tune every layer');
    const astral = verify(2, 'Routing costs 𝒪(n · n/256) dot products');
    expect(astral?.matchType).toBe('exact');
    expect(textAt(astral)).toBe('Routing costs 𝒪(n · n/256) dot products');
  });

  it('repairs a quote with one dropped word using the strict fuzzy match', () => {
    const match = verify(1, 'The model was trained on 8 A100 GPUs for 36 hours, using the AdamW optimizer');
    expect(match?.matchType).toBe('fuzzy');
    expect(textAt(match)).toBe(
      'The model was trained on 8 NVIDIA A100 GPUs for 36 hours, using the AdamW optimizer',
    );
  });

  it('rejects paraphrases, invented sentences and text outside the retrieved passages', () => {
    expect(verify(1, 'The network was trained using eight graphics cards for a day and a half')).toBeNull();
    expect(verify(1, 'Tidal achieves state of the art results on every benchmark')).toBeNull();
    expect(verify(1, 'This sentence is outside of every passage')).toBeNull();
  });

  it('rejects quotes too short to be meaningful evidence', () => {
    expect(verify(1, '36 hours')).toBeNull();
    expect(verify(1, '   ')).toBeNull();
  });

  it('trusts a native span only when it reproduces the quote', () => {
    const p1 = passages()[0]!;
    const start = p1.content.indexOf('The model was trained');
    const end = p1.content.indexOf(',', start);
    const quote = p1.content.slice(start, end);
    const native = verify(1, quote, { start, end });
    expect(native).toMatchObject({ matchType: 'exact', start: p1.start + start, end: p1.start + end });

    // A span off by a few characters (e.g. counted in code points) falls back to text search.
    const shifted = verify(1, quote, { start: start + 2, end: end + 2 });
    expect(textAt(shifted)).toBe(quote);
  });

  it('accepts a short native citation (the provider guarantees it)', () => {
    const p1 = passages()[0]!;
    const start = p1.content.indexOf('Tidal routes attention.');
    const match = verify(1, 'Tidal routes attention.', {
      start,
      end: start + 'Tidal routes attention.'.length,
    });
    expect(textAt(match)).toBe('Tidal routes attention.');
  });
});

describe('cleanQuote', () => {
  it('removes wrapping quotes and ellipses and keeps the longest elided part', () => {
    expect(cleanQuote('“trained on 8 NVIDIA A100 GPUs…”')).toBe('trained on 8 NVIDIA A100 GPUs');
    expect(cleanQuote('"short ... the much longer part of the quote"')).toBe(
      'the much longer part of the quote',
    );
  });
});

describe('fold', () => {
  it('keeps a map from every folded character to its original range', () => {
    const input = 'A  “B”\n—ﬁ';
    const folded = fold(input);
    expect(folded.text).toBe('a "b" -fi');
    const fiStart = folded.text.indexOf('fi');
    expect(input.slice(folded.starts[fiStart], folded.ends[fiStart + 1])).toBe('ﬁ');
  });
});
