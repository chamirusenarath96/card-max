/**
 * Unit tests for src/lib/search/hybridSearch.ts
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Stage 4; AC6 RRF fusion, AC14 no vectors, AC16 keyword-only when no vector hits)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockAggregate, mockFind, mockLean } = vi.hoisted(() => {
  const mockLean = vi.fn();
  const mockSelect = vi.fn(() => ({ lean: mockLean }));
  const mockFind = vi.fn(() => ({ select: mockSelect }));
  return { mockAggregate: vi.fn(), mockFind, mockLean };
});

vi.mock("@/lib/models/offer.model", () => ({
  OfferModel: { aggregate: mockAggregate, find: mockFind },
}));

import { planHybridPage, runHybridSearch, HYBRID_CANDIDATES } from "./hybridSearch";
import { HYBRID_FUSION } from "./hybrid";
import { EMBEDDING_DIMS } from "@/lib/ai/embeddingProfile";

const VECTOR = Array.from({ length: EMBEDDING_DIMS }, () => 0.1);
const SEARCH_STAGE = { $search: { index: "offers_search", text: { query: "x", path: "title" } } };
const FILTER = { isExpired: false };
const SORT = { score: { $meta: "searchScore" }, createdAt: -1, _id: -1 };

type Pipeline = Array<Record<string, unknown>>;
const isVectorPipeline = (p: Pipeline) => p.some((s) => "$vectorSearch" in s);
const hasCount = (p: Pipeline) => p.some((s) => "$count" in s);
const hasNin = (p: Pipeline) => p.some((s) => JSON.stringify(s).includes("$nin"));

/** Routes aggregate() calls by pipeline shape. */
function setupAggregate({
  keyword,
  vector,
  restCount = 0,
  rest = [],
}: {
  keyword: string[];
  vector: string[] | Error;
  restCount?: number;
  rest?: Record<string, unknown>[];
}) {
  mockAggregate.mockImplementation(async (pipeline: Pipeline) => {
    if (isVectorPipeline(pipeline)) {
      if (vector instanceof Error) throw vector;
      return vector.map((_id) => ({ _id }));
    }
    if (hasCount(pipeline)) return restCount ? [{ total: restCount }] : [];
    if (hasNin(pipeline)) return rest;
    return keyword.map((_id) => ({ _id }));
  });
}

const base = { searchStage: SEARCH_STAGE, filter: FILTER, searchSort: SORT, queryVector: VECTOR };

describe("planHybridPage", () => {
  it("serves the first page from the fused window", () => {
    expect(planHybridPage(30, 0, 20)).toEqual({ windowStart: 0, windowEnd: 20, restSkip: 0, restLimit: 0 });
  });
  it("spills into the keyword remainder when the window runs out mid-page", () => {
    expect(planHybridPage(30, 20, 20)).toEqual({ windowStart: 20, windowEnd: 30, restSkip: 0, restLimit: 10 });
  });
  it("skips into the remainder for pages past the window", () => {
    expect(planHybridPage(30, 40, 20)).toEqual({ windowStart: 30, windowEnd: 30, restSkip: 10, restLimit: 20 });
  });
});

describe("runHybridSearch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null (keyword-only) when there are no vector hits (AC16)", async () => {
    setupAggregate({ keyword: ["a", "b"], vector: [] });
    expect(await runHybridSearch({ ...base, skip: 0, limit: 20 })).toBeNull();
    expect(mockFind).not.toHaveBeenCalled();
  });

  it("returns null when $vectorSearch throws", async () => {
    setupAggregate({ keyword: ["a"], vector: new Error("index not READY") });
    expect(await runHybridSearch({ ...base, skip: 0, limit: 20 })).toBeNull();
  });

  it("returns null when the query vector has the wrong dimension", async () => {
    setupAggregate({ keyword: ["a"], vector: ["b"] });
    expect(await runHybridSearch({ ...base, queryVector: [0.1, 0.2], skip: 0, limit: 20 })).toBeNull();
    expect(mockAggregate).not.toHaveBeenCalled();
  });

  it("propagates a keyword ($search) failure so the caller can fall back", async () => {
    mockAggregate.mockImplementation(async (pipeline: Pipeline) => {
      if (isVectorPipeline(pipeline)) return [{ _id: "v" }];
      throw new Error("$search unavailable");
    });
    await expect(runHybridSearch({ ...base, skip: 0, limit: 20 })).rejects.toThrow("$search unavailable");
  });

  it("fuses keyword and vector ids with RRF and returns docs in fused order (AC6)", async () => {
    // "b" is in both lists → ranks first; then vector #2 "v" (weight 2) before keyword #1 "a".
    setupAggregate({ keyword: ["a", "b"], vector: ["b", "v"] });
    mockLean.mockResolvedValue([{ _id: "v" }, { _id: "a" }, { _id: "b" }]); // storage order

    const result = await runHybridSearch({ ...base, skip: 0, limit: 20 });
    expect(result).not.toBeNull();
    expect(result!.raw.map((d) => d._id)).toEqual(["b", "v", "a"]);
    expect(result!.total).toBe(3);
    expect(result!.fused).toBe(3);
    expect(result!.vectorHits).toBe(2);
    // no remainder count needed when the keyword list was not truncated
    expect(mockAggregate.mock.calls.some(([p]) => hasCount(p as Pipeline))).toBe(false);
  });

  it("applies the route filter to the vector side and keeps the pre-filter", async () => {
    setupAggregate({ keyword: [], vector: ["v"] });
    mockLean.mockResolvedValue([{ _id: "v" }]);
    await runHybridSearch({ ...base, filter: { isExpired: false, offerType: "bogo" }, skip: 0, limit: 20 });

    const vectorPipeline = mockAggregate.mock.calls.map(([p]) => p as Pipeline).find(isVectorPipeline)!;
    const vs = vectorPipeline[0].$vectorSearch as { limit: number; numCandidates: number; filter: unknown };
    expect(vs.limit).toBe(HYBRID_CANDIDATES);
    expect(vs.numCandidates).toBeGreaterThanOrEqual(10 * HYBRID_CANDIDATES);
    expect(JSON.stringify(vs.filter)).toContain('"isExpired":false');
    expect(vectorPipeline).toContainEqual({ $match: { isExpired: false, offerType: "bogo" } });
  });

  it("serves meaning-only matches when keyword search finds nothing", async () => {
    setupAggregate({ keyword: [], vector: ["v1", "v2"] });
    mockLean.mockResolvedValue([{ _id: "v2" }, { _id: "v1" }]);
    const result = await runHybridSearch({ ...base, skip: 0, limit: 20 });
    expect(result!.raw.map((d) => d._id)).toEqual(["v1", "v2"]);
    expect(result!.total).toBe(2);
  });

  it("counts and pages through keyword matches beyond the fused window", async () => {
    const keyword = Array.from({ length: 50 }, (_, i) => `k${i}`);
    setupAggregate({ keyword, vector: ["v"], restCount: 7, rest: [{ _id: "k60" }, { _id: "k61" }] });
    // 51 fused; page 3 of 20 → window 40..51 (11) + 9 from the remainder
    mockLean.mockResolvedValue(
      [...keyword.slice(0, 50), "v"].map((_id) => ({ _id })),
    );
    const result = await runHybridSearch({ ...base, skip: 40, limit: 20 });
    expect(result!.total).toBe(51 + 7);
    expect(result!.raw.slice(-2).map((d) => d._id)).toEqual(["k60", "k61"]);

    const restPipeline = mockAggregate.mock.calls
      .map(([p]) => p as Pipeline)
      .find((p) => hasNin(p) && !hasCount(p))!;
    expect(restPipeline).toContainEqual({ $skip: 0 });
    expect(restPipeline).toContainEqual({ $limit: 9 });
    // AC14: the remainder pipeline projects out vectors
    expect(restPipeline.find((s) => "$project" in s)).toEqual({
      $project: { __v: 0, embedding: 0, embedding_v2: 0 },
    });
    const nin = (restPipeline.find((s) => hasNin([s])) as { $match: { _id: { $nin: unknown[] } } }).$match._id.$nin;
    expect(nin).toHaveLength(51);
  });

  it("does not query the remainder when the page lies inside the fused window", async () => {
    const keyword = Array.from({ length: 50 }, (_, i) => `k${i}`);
    setupAggregate({ keyword, vector: ["v"], restCount: 7 });
    mockLean.mockResolvedValue([...keyword, "v"].map((_id) => ({ _id })));
    const result = await runHybridSearch({ ...base, skip: 0, limit: 20 });
    expect(result!.raw).toHaveLength(20);
    expect(mockAggregate.mock.calls.filter(([p]) => hasNin(p as Pipeline) && !hasCount(p as Pipeline))).toHaveLength(0);
  });

  it("limits the keyword list to HYBRID_FUSION.keywordCandidates", async () => {
    setupAggregate({ keyword: ["a"], vector: ["v"] });
    mockLean.mockResolvedValue([{ _id: "a" }, { _id: "v" }]);
    await runHybridSearch({ ...base, skip: 0, limit: 20 });
    const keywordPipeline = mockAggregate.mock.calls
      .map(([p]) => p as Pipeline)
      .find((p) => !isVectorPipeline(p) && !hasNin(p) && !hasCount(p))!;
    expect(keywordPipeline).toContainEqual({ $limit: HYBRID_FUSION.keywordCandidates });
  });

  it("vectorWeight decides between equally ranked keyword and vector hits", async () => {
    setupAggregate({ keyword: ["k"], vector: ["v"] });
    mockLean.mockResolvedValue([{ _id: "k" }, { _id: "v" }]);
    const heavy = await runHybridSearch({ ...base, skip: 0, limit: 20, vectorWeight: 2 });
    expect(heavy!.raw.map((d) => d._id)).toEqual(["v", "k"]);
    const light = await runHybridSearch({ ...base, skip: 0, limit: 20, vectorWeight: 0.5 });
    expect(light!.raw.map((d) => d._id)).toEqual(["k", "v"]);
  });

  it("fetches window docs with find() (embedding is select:false) and drops missing ones", async () => {
    setupAggregate({ keyword: ["a"], vector: ["gone"] });
    mockLean.mockResolvedValue([{ _id: "a" }]);
    const result = await runHybridSearch({ ...base, skip: 0, limit: 20 });
    expect(mockFind).toHaveBeenCalledWith({ _id: { $in: expect.arrayContaining(["a", "gone"]) } });
    expect(result!.raw.map((d) => d._id)).toEqual(["a"]);
  });
});
