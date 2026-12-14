/**
 * Reciprocal-rank fusion (RRF) for hybrid keyword + vector search.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision — "Hybrid strategy"; Stage 4)
 *
 * Each input list is an ordered array of ids, best first. An id's fused score
 * is Σ 1 / (k + rank) over every list it appears in (rank is 1-based). Ties are
 * broken by the id's best (lowest) rank in any list, then by first appearance
 * across the lists in argument order, so the output is fully deterministic.
 */

export const DEFAULT_RRF_K = 60;

export interface FusedResult {
  id: string;
  score: number;
}

export function reciprocalRankFusion(
  lists: ReadonlyArray<ReadonlyArray<string>>,
  k: number = DEFAULT_RRF_K
): FusedResult[] {
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`RRF k must be a non-negative finite number, got ${k}`);
  }

  const scores = new Map<string, number>();
  const bestRank = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  let order = 0;

  for (const list of lists) {
    const seenInList = new Set<string>();
    list.forEach((id, index) => {
      // A duplicated id inside one list only counts at its best position.
      if (seenInList.has(id)) return;
      seenInList.add(id);
      const rank = index + 1;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
      bestRank.set(id, Math.min(bestRank.get(id) ?? Infinity, rank));
      if (!firstSeen.has(id)) firstSeen.set(id, order++);
    });
  }

  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (bestRank.get(a.id) ?? 0) - (bestRank.get(b.id) ?? 0) ||
        (firstSeen.get(a.id) ?? 0) - (firstSeen.get(b.id) ?? 0)
    );
}

/** Convenience: fused ids only, optionally truncated to `limit`. */
export function fuseRankedIds(
  lists: ReadonlyArray<ReadonlyArray<string>>,
  limit?: number,
  k: number = DEFAULT_RRF_K
): string[] {
  const ids = reciprocalRankFusion(lists, k).map((r) => r.id);
  return limit === undefined ? ids : ids.slice(0, limit);
}
