/**
 * Unit tests for src/lib/search/vectorSearch.ts
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Stage 2; AC5 non-expired pre-filter, AC14 projection, AC16 numCandidates + min score)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockAggregate } = vi.hoisted(() => ({ mockAggregate: vi.fn() }));

vi.mock("@/lib/models/offer.model", () => ({
  OfferModel: { aggregate: mockAggregate },
}));

import {
  buildVectorPreFilter,
  buildVectorSearchPipeline,
  vectorSearchOffers,
  OFFER_VECTOR_INDEX,
  OFFER_VECTOR_INDEX_NAME,
  MIN_VECTOR_SCORE,
  MAX_NUM_CANDIDATES,
} from "./vectorSearch";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "@/lib/ai/embeddingProfile";

const VECTOR = Array.from({ length: EMBEDDING_DIMS }, () => 0.1);
const NOW = new Date("2026-12-16T15:30:00Z");
const TODAY = new Date("2026-12-16T00:00:00Z");

type Stage = Record<string, Record<string, unknown>>;
const stage = (pipeline: unknown[], key: string) =>
  (pipeline as Stage[]).find((s) => key in s)?.[key] as Record<string, unknown>;

describe("OFFER_VECTOR_INDEX", () => {
  it("indexes `embedding` with the profile's dims and cosine similarity", () => {
    expect(OFFER_VECTOR_INDEX.type).toBe("vectorSearch");
    expect(OFFER_VECTOR_INDEX.name).toBe(OFFER_VECTOR_INDEX_NAME);
    expect(OFFER_VECTOR_INDEX.definition.fields[0]).toEqual({
      type: "vector",
      path: "embedding",
      numDimensions: EMBEDDING_DIMS,
      similarity: "cosine",
    });
  });

  it("declares every field the pre-filter uses as a filter field", () => {
    const filterPaths = OFFER_VECTOR_INDEX.definition.fields.filter((f) => f.type === "filter").map((f) => f.path);
    expect(filterPaths).toEqual(
      expect.arrayContaining(["isExpired", "validUntil", "bank", "category", "embeddingModel", "embeddingDims"]),
    );
    const used = (buildVectorPreFilter(NOW).$and as Record<string, unknown>[]).flatMap((c) => Object.keys(c));
    for (const path of used) expect(filterPaths).toContain(path);
  });
});

describe("buildVectorPreFilter", () => {
  it("always requires non-expired offers from the current embedding profile (AC5)", () => {
    expect(buildVectorPreFilter(NOW)).toEqual({
      $and: [
        { isExpired: false },
        { validUntil: { $gte: TODAY } },
        { embeddingModel: EMBEDDING_PROFILE_ID },
        { embeddingDims: EMBEDDING_DIMS },
      ],
    });
  });

  it("ANDs extra conditions without dropping the non-expired clauses", () => {
    const f = buildVectorPreFilter(NOW, { bank: "hnb" });
    expect(f.$and).toContainEqual({ isExpired: false });
    expect(f.$and).toContainEqual({ bank: "hnb" });
  });
});

describe("buildVectorSearchPipeline", () => {
  it("starts with $vectorSearch on the offers_vector index with the non-expired pre-filter", () => {
    const p = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 6, now: NOW });
    expect(Object.keys(p[0]!)).toEqual(["$vectorSearch"]);
    const vs = stage(p, "$vectorSearch");
    expect(vs).toMatchObject({ index: "offers_vector", path: "embedding", queryVector: VECTOR, limit: 6 });
    expect(vs.filter).toEqual(buildVectorPreFilter(NOW));
  });

  it("sets numCandidates to at least 10 × limit (AC16)", () => {
    for (const limit of [1, 6, 20, 50]) {
      const vs = stage(buildVectorSearchPipeline({ queryVector: VECTOR, limit, now: NOW }), "$vectorSearch");
      expect(vs.numCandidates as number).toBeGreaterThanOrEqual(10 * limit);
    }
  });

  it("caps numCandidates at the Atlas maximum", () => {
    const vs = stage(buildVectorSearchPipeline({ queryVector: VECTOR, limit: 5000, now: NOW }), "$vectorSearch");
    expect(vs.numCandidates).toBe(MAX_NUM_CANDIDATES);
  });

  it("drops hits below the minimum score (default and override) (AC16)", () => {
    const p = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 6, now: NOW });
    expect(stage(p, "$addFields")).toEqual({ vectorScore: { $meta: "vectorSearchScore" } });
    expect(p).toContainEqual({ $match: { vectorScore: { $gte: MIN_VECTOR_SCORE } } });
    // Tuned on the eval set (spec 087 §4): best hybrid recall@5 / MRR@10.
    expect(MIN_VECTOR_SCORE).toBe(0.78);
    const custom = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 6, now: NOW, minScore: 0.9 });
    expect(custom).toContainEqual({ $match: { vectorScore: { $gte: 0.9 } } });
  });

  it("excludes ids after the vector stage and over-fetches by that many", () => {
    const p = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 6, excludeIds: ["abc"], now: NOW });
    expect(stage(p, "$vectorSearch").limit).toBe(7);
    expect(p).toContainEqual({ $match: { $expr: { $not: { $in: [{ $toString: "$_id" }, ["abc"]] } } } });
    expect(p).toContainEqual({ $limit: 6 });
  });

  it("projects out embedding, embedding_v2 and __v as the last stage (AC14)", () => {
    const p = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 6, now: NOW });
    expect(p[p.length - 1]).toEqual({ $project: { __v: 0, embedding: 0, embedding_v2: 0 } });
  });

  it("rejects a query vector of the wrong dimension (never mix profiles)", () => {
    expect(() => buildVectorSearchPipeline({ queryVector: [0.1, 0.2], limit: 6 })).toThrow(/dims/);
  });

  it("rejects a non-positive limit", () => {
    expect(() => buildVectorSearchPipeline({ queryVector: VECTOR, limit: 0 })).toThrow(/limit/);
  });
});

describe("vectorSearchOffers", () => {
  beforeEach(() => {
    mockAggregate.mockReset();
  });

  it("runs the pipeline through OfferModel.aggregate and returns the hits", async () => {
    mockAggregate.mockResolvedValue([{ _id: "1", vectorScore: 0.9 }]);
    const hits = await vectorSearchOffers({ queryVector: VECTOR, limit: 3, now: NOW });
    expect(hits).toEqual([{ _id: "1", vectorScore: 0.9 }]);
    expect(mockAggregate).toHaveBeenCalledWith(buildVectorSearchPipeline({ queryVector: VECTOR, limit: 3, now: NOW }));
  });

  it("propagates aggregate errors so callers can fall back", async () => {
    mockAggregate.mockRejectedValue(new Error("index not found"));
    await expect(vectorSearchOffers({ queryVector: VECTOR, limit: 3 })).rejects.toThrow("index not found");
  });
});

describe("buildVectorSearchPipeline — postFilter (Stage 4)", () => {
  it("adds the post-filter as a $match after the min-score stage", () => {
    const pipeline = buildVectorSearchPipeline({
      queryVector: VECTOR,
      limit: 50,
      postFilter: { offerType: "percentage" },
      now: NOW,
    }) as unknown as Stage[];
    const minScoreIdx = pipeline.findIndex((s) => "$match" in s && "vectorScore" in s.$match);
    const postIdx = pipeline.findIndex((s) => "$match" in s && "offerType" in s.$match);
    expect(postIdx).toBe(minScoreIdx + 1);
    // the non-expired pre-filter is still inside $vectorSearch
    expect(JSON.stringify(stage(pipeline, "$vectorSearch").filter)).toContain('"isExpired":false');
  });

  it("omits an empty post-filter", () => {
    const pipeline = buildVectorSearchPipeline({ queryVector: VECTOR, limit: 5, postFilter: {}, now: NOW }) as unknown as Stage[];
    expect(pipeline.filter((s) => "$match" in s)).toHaveLength(1);
  });
});
