/**
 * Atlas Vector Search over offer embeddings (Stage 2).
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision §3, §4; AC5, AC14, AC16)
 *
 * - `OFFER_VECTOR_INDEX` is the checked-in index definition; the migration
 *   `scripts/migrate-087-vector-index.ts` creates/updates it in Atlas.
 * - `buildVectorSearchPipeline()` always pre-filters inside `$vectorSearch` to
 *   non-expired offers whose vector came from the current embedding profile
 *   (never mixes vectors from two models — Edge Cases), sets
 *   `numCandidates` ≥ 10 × limit, drops hits below `MIN_VECTOR_SCORE` and
 *   projects out the vectors (`OFFER_PUBLIC_PROJECTION`).
 * - `vectorSearchOffers()` runs it through the Mongoose `Offer` model's
 *   `aggregate()` — no raw driver calls.
 */
import type { PipelineStage } from "mongoose";
import { OfferModel } from "../models/offer.model";
import { OFFER_PUBLIC_PROJECTION } from "../offers/projection";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "../ai/embeddingProfile";

export const OFFER_VECTOR_INDEX_NAME = "offers_vector";

/** Atlas `vectorSearch` index on `offers.embedding` (§3). `numDimensions` must equal the profile's dims. */
export const OFFER_VECTOR_INDEX = {
  name: OFFER_VECTOR_INDEX_NAME,
  type: "vectorSearch",
  definition: {
    fields: [
      { type: "vector", path: "embedding", numDimensions: EMBEDDING_DIMS, similarity: "cosine" },
      { type: "filter", path: "isExpired" },
      { type: "filter", path: "validUntil" },
      { type: "filter", path: "bank" },
      { type: "filter", path: "category" },
      { type: "filter", path: "embeddingModel" },
      { type: "filter", path: "embeddingDims" },
    ],
  },
} as const;

/** `numCandidates` = this × the number of results requested (AC16). */
export const VECTOR_CANDIDATE_MULTIPLIER = 10;
/** Atlas caps `numCandidates` at 10,000. */
export const MAX_NUM_CANDIDATES = 10_000;
/**
 * Minimum `vectorSearchScore` kept (AC16). For `cosine` Atlas reports
 * (1 + cos) / 2, so 0.78 ≙ cosine 0.56. Tuned on the eval set (spec 087 §4,
 * `npm run eval:search -- --from-db --sweep`): it gives the best hybrid
 * recall@5 / MRR@10; at 0.75 every one of the top 50 hits passed, so the
 * cut-off filtered nothing.
 */
export const MIN_VECTOR_SCORE = 0.78;

export interface VectorSearchOptions {
  queryVector: number[];
  limit: number;
  /** Offer ids (hex strings) to leave out, e.g. the source offer for /similar. */
  excludeIds?: string[];
  /** Extra conditions ANDed into the `$vectorSearch` filter (indexed filter fields only). */
  filter?: Record<string, unknown>;
  minScore?: number;
  /**
   * Arbitrary `$match` applied after the vector stage (e.g. the `/api/offers`
   * filters on non-indexed fields such as `offerType` — Stage 4). It can only
   * narrow the `limit` nearest hits, never widen them.
   */
  postFilter?: Record<string, unknown>;
  /** Clock for the non-expired pre-filter (tests). */
  now?: Date;
}

/** Start of the UTC day — an offer whose `validUntil` is today is still live today. */
function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Non-expired + current-profile pre-filter that every vector query carries (AC5). */
export function buildVectorPreFilter(now: Date, extra?: Record<string, unknown>): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = [
    { isExpired: false },
    { validUntil: { $gte: startOfUtcDay(now) } },
    { embeddingModel: EMBEDDING_PROFILE_ID },
    { embeddingDims: EMBEDDING_DIMS },
  ];
  if (extra && Object.keys(extra).length > 0) conditions.push(extra);
  return { $and: conditions };
}

export function buildVectorSearchPipeline({
  queryVector,
  limit,
  excludeIds = [],
  filter,
  minScore = MIN_VECTOR_SCORE,
  postFilter,
  now = new Date(),
}: VectorSearchOptions): PipelineStage[] {
  if (queryVector.length !== EMBEDDING_DIMS) {
    throw new Error(`queryVector has ${queryVector.length} dims; profile expects ${EMBEDDING_DIMS}`);
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`limit must be a positive integer, got ${limit}`);
  }
  // Excluded ids are removed after the vector stage, so over-fetch by that many.
  const vectorLimit = limit + excludeIds.length;
  const numCandidates = Math.min(
    Math.max(vectorLimit * VECTOR_CANDIDATE_MULTIPLIER, VECTOR_CANDIDATE_MULTIPLIER),
    MAX_NUM_CANDIDATES,
  );

  const pipeline: PipelineStage[] = [
    {
      $vectorSearch: {
        index: OFFER_VECTOR_INDEX_NAME,
        path: "embedding",
        queryVector,
        numCandidates,
        limit: vectorLimit,
        filter: buildVectorPreFilter(now, filter),
      },
    } as PipelineStage,
    { $addFields: { vectorScore: { $meta: "vectorSearchScore" } } },
    { $match: { vectorScore: { $gte: minScore } } },
  ];
  if (postFilter && Object.keys(postFilter).length > 0) {
    pipeline.push({ $match: postFilter });
  }
  if (excludeIds.length > 0) {
    // Compare as strings so callers can pass plain hex ids.
    pipeline.push({ $match: { $expr: { $not: { $in: [{ $toString: "$_id" }, excludeIds] } } } });
  }
  pipeline.push({ $limit: limit }, { $project: { ...OFFER_PUBLIC_PROJECTION } });
  return pipeline;
}

export type VectorSearchHit = Record<string, unknown> & { _id: unknown; vectorScore: number };

/** Nearest non-expired offers to `queryVector`, best first. Throws if `$vectorSearch` fails. */
export async function vectorSearchOffers(options: VectorSearchOptions): Promise<VectorSearchHit[]> {
  const pipeline = buildVectorSearchPipeline(options);
  return OfferModel.aggregate<VectorSearchHit>(pipeline);
}
