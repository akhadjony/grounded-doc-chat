import { describe, expect, it } from 'vitest';
import { reciprocalRankFusion } from '../../../src/retrieval/rrf.js';

describe('reciprocalRankFusion', () => {
  it('rewards agreement between retrievers over a single top rank', () => {
    const lexical = ['a', 'b', 'c'];
    const vector = ['d', 'b', 'a'];
    const fused = reciprocalRankFusion([lexical, vector], 60);
    expect(fused.map((r) => r.id)).toEqual(['a', 'b', 'd', 'c']);
    expect(fused[0]).toMatchObject({ ranks: [1, 3] });
    expect(fused.find((r) => r.id === 'c')!.ranks).toEqual([3, null]);
  });

  it('computes the textbook score', () => {
    const [top] = reciprocalRankFusion([['x'], ['x']], 60);
    expect(top!.score).toBeCloseTo(2 / 61, 10);
  });

  it('handles empty lists and duplicates', () => {
    expect(reciprocalRankFusion([[], []])).toEqual([]);
    const fused = reciprocalRankFusion([['a', 'a', 'b']]);
    expect(fused.map((r) => [r.id, r.ranks[0]])).toEqual([
      ['a', 1],
      ['b', 3],
    ]);
  });
});
