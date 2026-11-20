export interface FusedResult {
  id: string;
  score: number;
  /** 1-based rank in each input list, or null when the list didn't contain the id. */
  ranks: (number | null)[];
}

/**
 * Reciprocal Rank Fusion (Cormack et al., 2009): score(d) = Σ 1 / (k + rank_i(d)).
 * It only uses ranks, so lexical scores (ts_rank) and cosine similarities, which live on
 * incomparable scales, never need calibrating. k = 60 is the commonly used default; it damps the
 * advantage of the very top ranks so agreement between retrievers matters more.
 */
export function reciprocalRankFusion(lists: readonly (readonly string[])[], k = 60): FusedResult[] {
  const fused = new Map<string, FusedResult>();
  lists.forEach((list, listIndex) => {
    list.forEach((id, index) => {
      let entry = fused.get(id);
      if (!entry) {
        entry = { id, score: 0, ranks: lists.map(() => null) };
        fused.set(id, entry);
      }
      if (entry.ranks[listIndex] !== null) return; // ignore duplicates within one list
      entry.score += 1 / (k + index + 1);
      entry.ranks[listIndex] = index + 1;
    });
  });
  return [...fused.values()].sort((a, b) => b.score - a.score || bestRank(a) - bestRank(b));
}

function bestRank(result: FusedResult): number {
  return Math.min(...result.ranks.map((r) => r ?? Number.POSITIVE_INFINITY));
}
