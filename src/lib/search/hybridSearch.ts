/**
 * Hybrid keyword + vector search for `GET /api/offers?q=` (Stage 4).
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision §4; AC6, AC7, AC14, AC16)
 *
 * The top `HYBRID_FUSION.keywordCandidates` keyword hits (Atlas `$search` +
 * the route's filters) and the top `HYBRID_CANDIDATES` vector hits
 * (`$vectorSearch`, non-expired pre-filter, min score, then the same filters)
 * are fused with weighted RRF (`HYBRID_FUSION`). Results are paginated as: the fused window first, then the remaining
 * keyword matches (keyword order) that are not already in the window, so no
 * offer appears twice across pages and `total` stays exact.
 *
 * `runHybridSearch()` returns `null` when there are no vector hits — no
 * current-profile vectors, nothing above the min score, or `$vectorSearch`
 * failed — and the caller serves keyword-only results (AC16). A keyword
 * (`$search`) failure is thrown so the caller's regex fallback still applies.
 */
import type { PipelineStage } from "mongoose";
import { OfferModel } from "../models/offer.model";
import { OFFER_PUBLIC_PROJECTION } from "../offers/projection";
import { fuseRankedIds, HYBRID_FUSION } from "./hybrid";
import { buildVectorSearchPipeline } from "./vectorSearch";

/** Vector candidate depth before fusion (§4). */
export const HYBRID_CANDIDATES = HYBRID_FUSION.vectorCandidates;

export interface HybridPagePlan {
  /** Slice of the fused id list shown on this page. */
  windowStart: number;
  windowEnd: number;
  /** Offset/limit into the keyword matches that are not in the fused list. */
  restSkip: number;
  restLimit: number;
}

/** Splits page `skip`/`limit` between the fused window and the keyword remainder. */
export function planHybridPage(fusedCount: number, skip: number, limit: number): HybridPagePlan {
  const windowStart = Math.min(skip, fusedCount);
  const windowEnd = Math.min(skip + limit, fusedCount);
  const shown = windowEnd - windowStart;
  return {
    windowStart,
    windowEnd,
    restSkip: Math.max(0, skip - fusedCount),
    restLimit: limit - shown,
  };
}

export interface HybridSearchOptions {
  /** The route's Atlas `$search` stage. */
  searchStage: PipelineStage;
  /** The route's `$match` filter (expired, bank, category, dates, ...). */
  filter: Record<string, unknown>;
  /** Keyword sort (search score, then the route's tiebreak). */
  searchSort: Record<string, unknown>;
  queryVector: number[];
  skip: number;
  limit: number;
  rrfK?: number;
  /** Vector hits fed into fusion. */
  candidates?: number;
  /** Keyword hits fed into fusion. */
  keywordCandidates?: number;
  /** Weight of the vector list in RRF (keyword = 1). */
  vectorWeight?: number;
}

export interface HybridSearchResult {
  raw: Record<string, unknown>[];
  total: number;
  /** Fused-list size, for logs. */
  fused: number;
  vectorHits: number;
}

type IdDoc = { _id: unknown };

/** Runs hybrid search, or returns `null` when there are no vector hits (keyword-only). */
export async function runHybridSearch({
  searchStage,
  filter,
  searchSort,
  queryVector,
  skip,
  limit,
  rrfK = HYBRID_FUSION.rrfK,
  candidates = HYBRID_CANDIDATES,
  keywordCandidates = HYBRID_FUSION.keywordCandidates,
  vectorWeight = HYBRID_FUSION.vectorWeight,
}: HybridSearchOptions): Promise<HybridSearchResult | null> {
  const keywordBase: PipelineStage[] = [searchStage, { $match: filter }];

  let vectorPipeline: PipelineStage[];
  try {
    vectorPipeline = [
      ...buildVectorSearchPipeline({ queryVector, limit: candidates, postFilter: filter }),
      { $project: { _id: 1 } },
    ];
  } catch (err) {
    console.warn("[search] vector pipeline rejected, using keyword-only:", (err as Error).message);
    return null;
  }

  const [keywordDocs, vectorDocs] = await Promise.all([
    OfferModel.aggregate<IdDoc>([
      ...keywordBase,
      { $sort: searchSort } as PipelineStage,
      { $limit: keywordCandidates },
      { $project: { _id: 1 } },
    ]),
    OfferModel.aggregate<IdDoc>(vectorPipeline).catch((err: unknown) => {
      console.warn("[search] $vectorSearch failed, using keyword-only:", (err as Error).message);
      return null;
    }),
  ]);

  if (!vectorDocs || vectorDocs.length === 0) return null;

  // Keep the original _id values so later $match stages compare like with like
  // (aggregate() does not cast strings to ObjectIds).
  const rawIds = new Map<string, unknown>();
  const toIds = (docs: IdDoc[]) =>
    docs.map((d) => {
      const id = String(d._id);
      if (!rawIds.has(id)) rawIds.set(id, d._id);
      return id;
    });
  const keywordIds = toIds(keywordDocs);
  const vectorIds = toIds(vectorDocs);

  const fused = fuseRankedIds([keywordIds, vectorIds], undefined, rrfK, [1, vectorWeight]);
  const fusedRaw = fused.map((id) => rawIds.get(id));
  const notFused: PipelineStage = { $match: { _id: { $nin: fusedRaw } } };

  // Every keyword match is already in the fused list unless the keyword list was truncated.
  let restTotal = 0;
  if (keywordIds.length >= keywordCandidates) {
    const counted = await OfferModel.aggregate<{ total?: number }>([
      ...keywordBase,
      notFused,
      { $count: "total" },
    ]);
    restTotal = counted[0]?.total ?? 0;
  }

  const plan = planHybridPage(fused.length, skip, limit);
  const windowIds = fused.slice(plan.windowStart, plan.windowEnd);

  const [windowDocs, restDocs] = await Promise.all([
    windowIds.length > 0
      ? OfferModel.find({ _id: { $in: windowIds } }) // find() casts string ids
          .select("-__v")
          .lean<Record<string, unknown>[]>()
      : Promise.resolve([] as Record<string, unknown>[]),
    plan.restLimit > 0 && restTotal > plan.restSkip
      ? OfferModel.aggregate<Record<string, unknown>>([
          ...keywordBase,
          notFused,
          { $sort: searchSort } as PipelineStage,
          { $skip: plan.restSkip },
          { $limit: plan.restLimit },
          { $project: { ...OFFER_PUBLIC_PROJECTION } },
        ])
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);

  // find() returns documents in storage order — restore the fused order.
  const byId = new Map(windowDocs.map((d) => [String(d._id), d]));
  const ordered = windowIds.flatMap((id) => {
    const doc = byId.get(id);
    return doc ? [doc] : [];
  });

  return {
    raw: [...ordered, ...restDocs],
    total: fused.length + restTotal,
    fused: fused.length,
    vectorHits: vectorIds.length,
  };
}
