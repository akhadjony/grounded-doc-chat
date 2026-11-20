import type { Embedder } from './embedder.js';

const STOPWORDS = new Set(
  'a an and are as at be by did do does for from has have how in is it its of on or that the their this to was were what when which who why with'.split(
    ' ',
  ),
);

/**
 * Deterministic, offline embedder for tests and demos: a hashed bag of crudely stemmed words.
 * Texts sharing words get similar vectors, which is enough to exercise the vector path end to end.
 * Not a semantic model.
 */
export class FakeEmbedder implements Embedder {
  constructor(
    readonly model = 'fake-hash-v1',
    private readonly dimensions = 256,
  ) {}

  embedDocuments(texts: string[]): Promise<number[][]> {
    return Promise.resolve(texts.map((t) => this.embed(t)));
  }

  embedQuery(text: string): Promise<number[]> {
    return Promise.resolve(this.embed(text));
  }

  private embed(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (STOPWORDS.has(word)) continue;
      const stem = word.replace(/(ing|ed|es|s)$/, '');
      vector[fnv1a(stem) % this.dimensions]! += 1;
    }
    const norm = Math.hypot(...vector);
    if (norm === 0) {
      vector[0] = 1; // a zero vector has no cosine distance
      return vector;
    }
    return vector.map((v) => v / norm);
  }
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
