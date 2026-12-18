/**
 * Reciprocal-rank fusion (RRF) for hybrid keyword + vector search.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision — "Hybrid strategy"; Stage 4)
 *
 * Each input list is an ordered array of ids, best first. An id's fused score
 * is Σ wᵢ / (k + rank) over every list i it appears in (rank is 1-based,
 * weight wᵢ defaults to 1 — plain RRF). Ties are
 * broken by the id's best (lowest) rank in any list, then by first appearance
 * across the lists in argument order, so the output is fully deterministic.
 */

export const DEFAULT_RRF_K = 60;

/**
 * Production fusion settings for `/api/offers?q=` (keyword list first, vector
 * list second). Tuned on the eval set — spec 087 §4; the eval imports these
 * so it always scores what production runs.
 */
export const HYBRID_FUSION = {
  /**
   * A small k makes rank differences near the top count for more, so a
   * vector hit ranked first is not outvoted by a weak keyword match that sits
   * mid-list in both lists (k=60 → 10: hybrid recall@5 53.4% → ~60%).
   */
  rrfK: 10,
  /** Weight of the vector list; the keyword list has weight 1 (→ 66.7% recall@5 with k=10). */
  vectorWeight: 2,
  /** Keyword hits fed into fusion (the rest are paged after the fused window). */
  keywordCandidates: 50,
  /** Vector hits fed into fusion. */
  vectorCandidates: 50,
} as const;

export interface FusedResult {
  id: string;
  score: number;
}

export function reciprocalRankFusion(
  lists: ReadonlyArray<ReadonlyArray<string>>,
  k: number = DEFAULT_RRF_K,
  weights?: ReadonlyArray<number>
): FusedResult[] {
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`RRF k must be a non-negative finite number, got ${k}`);
  }
  if (weights?.some((w) => !Number.isFinite(w) || w < 0)) {
    throw new RangeError(`RRF weights must be non-negative finite numbers, got ${weights.join(", ")}`);
  }

  const scores = new Map<string, number>();
  const bestRank = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  let order = 0;

  lists.forEach((list, listIndex) => {
    const weight = weights?.[listIndex] ?? 1;
    const seenInList = new Set<string>();
    list.forEach((id, index) => {
      // A duplicated id inside one list only counts at its best position.
      if (seenInList.has(id)) return;
      seenInList.add(id);
      const rank = index + 1;
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + rank));
      bestRank.set(id, Math.min(bestRank.get(id) ?? Infinity, rank));
      if (!firstSeen.has(id)) firstSeen.set(id, order++);
    });
  });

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
  k: number = DEFAULT_RRF_K,
  weights?: ReadonlyArray<number>
): string[] {
  const ids = reciprocalRankFusion(lists, k, weights).map((r) => r.id);
  return limit === undefined ? ids : ids.slice(0, limit);
}
