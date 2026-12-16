/**
 * Unit tests for GET /api/offers/[id]/similar
 * Spec: specs/features/046-offer-detail-page.md — AC7, AC8, AC9
 *
 * Mocks dbConnect and OfferModel so no real DB connection is needed.
 * Covers: category + date-overlap matching, excluding the source offer,
 * 404 for unknown source id, 400 for invalid ObjectId, category-only
 * fallback when the source has no validity dates, and the limit param.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── vi.hoisted: initialise mock refs before vi.mock hoisting ─────────────────

const { mockFindById, mockFindByIdLean, mockFindByIdSelect, mockFind, mockLimit, mockLean, mockVectorSearch } = vi.hoisted(() => {
  const mockLean = vi.fn();
  const mockSelect = vi.fn(() => ({ lean: mockLean }));
  const mockLimit = vi.fn(() => ({ select: mockSelect }));
  const mockSort = vi.fn(() => ({ limit: mockLimit }));
  const mockFind = vi.fn((_filter: Record<string, unknown>) => ({ sort: mockSort }));

  const mockFindByIdLean = vi.fn();
  const mockFindByIdSelect = vi.fn(() => ({ lean: mockFindByIdLean }));
  const mockFindById = vi.fn(() => ({ select: mockFindByIdSelect }));

  const mockVectorSearch = vi.fn();

  return { mockFindById, mockFindByIdLean, mockFindByIdSelect, mockFind, mockLimit, mockLean, mockVectorSearch };
});

vi.mock("@/lib/search/vectorSearch", () => ({
  vectorSearchOffers: mockVectorSearch,
}));

vi.mock("@/lib/db/connect", () => ({
  dbConnect: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/models/offer.model", () => ({
  OfferModel: { findById: mockFindById, find: mockFind },
}));

// ── Helpers ─────────────────────────────────────────────────────────────────

const SOURCE_ID = "64a000000000000000000001";
const UNKNOWN_ID = "64a000000000000000000002";
const BAD_ID = "not-an-object-id";

function makeSourceOffer(overrides: Record<string, unknown> = {}) {
  return {
    _id: { toString: () => SOURCE_ID },
    category: "dining",
    validFrom: new Date("2026-01-01"),
    validUntil: new Date("2026-12-31"),
    ...overrides,
  };
}

function makeSimilarOffer(overrides: Record<string, unknown> = {}) {
  return {
    _id: { toString: () => "64a000000000000000000003" },
    bank: "hnb",
    bankDisplayName: "Hatton National Bank",
    title: "10% off at KFC",
    merchant: "KFC",
    offerType: "percentage",
    discountPercentage: 10,
    discountLabel: "10% off",
    category: "dining",
    isExpired: false,
    sourceUrl: "https://www.hnb.lk/offers/kfc",
    scrapedAt: new Date("2026-01-01"),
    validFrom: new Date("2026-01-01"),
    validUntil: new Date("2026-12-31"),
    createdAt: new Date("2026-01-02"),
    updatedAt: new Date("2026-01-02"),
    ...overrides,
  };
}

function makeRequest(id: string, query = "") {
  return new NextRequest(`http://localhost:3000/api/offers/${id}/similar${query}`);
}

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

// ── Import route after mocks ──────────────────────────────────────────────────

import { GET } from "./route";

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("GET /api/offers/[id]/similar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByIdLean.mockResolvedValue(makeSourceOffer());
    mockLean.mockResolvedValue([makeSimilarOffer()]);
    mockVectorSearch.mockResolvedValue([]);
  });

  // AC7: same-category, date-overlapping offers

  it("returns 200 with { data: Offer[] } for a valid source id", async () => {
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ merchant: "KFC", category: "dining" });
  });

  it("queries by the source offer's category and excludes expired offers", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockFind).toHaveBeenCalledWith(
      expect.objectContaining({ category: "dining", isExpired: false }),
    );
  });

  it("applies a validity-window overlap filter when the source has validity dates", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const filterArg = mockFind.mock.calls[0]![0] as Record<string, unknown>;
    expect(filterArg.$and).toEqual([
      { $or: [{ validFrom: { $lte: new Date("2026-12-31") } }, { validFrom: null }] },
      { $or: [{ validUntil: { $gte: new Date("2026-01-01") } }, { validUntil: { $exists: false } }] },
      // Spec 084 AC18: candidates with applicableDates need one inside the source window;
      // candidates without applicableDates are kept.
      {
        $or: [
          { applicableDates: { $exists: false } },
          { applicableDates: { $size: 0 } },
          { applicableDates: { $elemMatch: { $gte: "2026-01-01", $lte: "2026-12-31" } } },
        ],
      },
    ]);
  });

  it("keeps candidate offers that have no validFrom (only an end date)", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const filterArg = mockFind.mock.calls[0]![0] as { $and: { $or: unknown[] }[] };
    expect(filterArg.$and[0]!.$or).toContainEqual({ validFrom: null });
  });

  it("serialises _id and date fields", async () => {
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const { data } = await res.json();
    expect(typeof data[0]._id).toBe("string");
    expect(data[0].validFrom).toBe("2026-01-01T00:00:00.000Z");
  });

  // AC7 fallback: category-only when source has no validity dates

  it("falls back to category-only matching when the source has no validity dates", async () => {
    mockFindByIdLean.mockResolvedValue(
      makeSourceOffer({ validFrom: undefined, validUntil: undefined }),
    );
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const filterArg = mockFind.mock.calls[0]![0] as Record<string, unknown>;
    expect(filterArg).not.toHaveProperty("$and");
    expect(filterArg).toEqual({ _id: { $ne: SOURCE_ID }, category: "dining", isExpired: false });
  });

  // AC8: excludes the source offer itself

  it("excludes the source offer's own id from the query", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const filterArg = mockFind.mock.calls[0]![0] as Record<string, unknown>;
    expect(filterArg._id).toEqual({ $ne: SOURCE_ID });
  });

  // AC9: 404 for unknown source id

  it("returns 404 when the source offer does not exist", async () => {
    mockFindByIdLean.mockResolvedValue(null);
    const res = await GET(makeRequest(UNKNOWN_ID), makeParams(UNKNOWN_ID));
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: "Offer not found" });
  });

  // 400: malformed ObjectId

  it("returns 400 for an invalid ObjectId string", async () => {
    const res = await GET(makeRequest(BAD_ID), makeParams(BAD_ID));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ error: "Invalid id" });
  });

  it("does not call dbConnect or findById for an invalid id", async () => {
    await GET(makeRequest(BAD_ID), makeParams(BAD_ID));
    expect(mockFindById).not.toHaveBeenCalled();
  });

  // limit param

  it("defaults the limit to 6", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockLimit).toHaveBeenCalledWith(6);
  });

  it("respects a custom limit query param", async () => {
    await GET(makeRequest(SOURCE_ID, "?limit=3"), makeParams(SOURCE_ID));
    expect(mockLimit).toHaveBeenCalledWith(3);
  });

  it("caps the limit at 20 even if a larger value is requested", async () => {
    await GET(makeRequest(SOURCE_ID, "?limit=100"), makeParams(SOURCE_ID));
    expect(mockLimit).toHaveBeenCalledWith(20);
  });

  it("falls back to the default limit for an invalid limit value", async () => {
    await GET(makeRequest(SOURCE_ID, "?limit=notanumber"), makeParams(SOURCE_ID));
    expect(mockLimit).toHaveBeenCalledWith(6);
  });

  // 500: unexpected DB error

  it("returns 500 when findById throws an unexpected error", async () => {
    mockFindById.mockImplementationOnce(() => {
      throw new Error("DB connection failed");
    });
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Internal server error" });
  });
});

// ── Spec 087 Stage 3 — semantic similar offers (AC5, AC14, AC16) ─────────────

import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "@/lib/ai/embeddingProfile";

const VECTOR = Array.from({ length: EMBEDDING_DIMS }, (_, i) => (i % 7) / 7);

function embeddedSource(overrides: Record<string, unknown> = {}) {
  return makeSourceOffer({
    embedding: VECTOR,
    embeddingModel: EMBEDDING_PROFILE_ID,
    embeddingDims: EMBEDDING_DIMS,
    ...overrides,
  });
}

function vectorHit(n: number, overrides: Record<string, unknown> = {}) {
  return makeSimilarOffer({
    _id: { toString: () => `64b00000000000000000000${n}` },
    title: `Vector hit ${n}`,
    category: "shopping",
    bank: "sampath_bank",
    vectorScore: 0.9,
    ...overrides,
  });
}

describe("GET /api/offers/[id]/similar — semantic (spec 087 Stage 3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByIdLean.mockResolvedValue(embeddedSource());
    mockLean.mockResolvedValue([makeSimilarOffer()]);
    mockVectorSearch.mockResolvedValue([]);
  });

  it("selects the source embedding + profile metadata", async () => {
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockFindByIdSelect).toHaveBeenCalledWith(expect.stringContaining("+embedding"));
    expect(mockFindByIdSelect).toHaveBeenCalledWith(expect.stringContaining("embeddingModel"));
  });

  it("queries vector search with the source vector, the limit and the source id excluded", async () => {
    mockVectorSearch.mockResolvedValue(Array.from({ length: 6 }, (_, i) => vectorHit(i)));
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockVectorSearch).toHaveBeenCalledWith({ queryVector: VECTOR, limit: 6, excludeIds: [SOURCE_ID] });
  });

  it("returns nearest neighbours from any bank/category, without the category query when full", async () => {
    mockVectorSearch.mockResolvedValue(Array.from({ length: 6 }, (_, i) => vectorHit(i)));
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const { data } = await res.json();
    expect(data).toHaveLength(6);
    expect(data[0]).toMatchObject({ title: "Vector hit 0", category: "shopping" });
    expect(mockFind).not.toHaveBeenCalled();
  });

  it("never returns the source offer or an expired offer, even if the vector stage leaks one", async () => {
    mockVectorSearch.mockResolvedValue([
      vectorHit(1, { _id: { toString: () => SOURCE_ID } }),
      vectorHit(2, { isExpired: true }),
      vectorHit(3),
    ]);
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const { data } = await res.json();
    const ids = data.map((d: { _id: string }) => d._id);
    expect(ids).not.toContain(SOURCE_ID);
    expect(data.some((d: { isExpired: boolean }) => d.isExpired)).toBe(false);
    expect(ids).toContain("64b000000000000000000003");
  });

  it("never returns embedding, vectorScore or __v in the response (AC14)", async () => {
    mockVectorSearch.mockResolvedValue([vectorHit(1, { embedding: VECTOR, __v: 0 })]);
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const { data } = await res.json();
    for (const d of data) {
      expect(d).not.toHaveProperty("embedding");
      expect(d).not.toHaveProperty("vectorScore");
      expect(d).not.toHaveProperty("__v");
    }
  });

  it("tops up with category matches (excluding vector hits) when fewer than limit clear the min score", async () => {
    mockVectorSearch.mockResolvedValue([vectorHit(1), vectorHit(2)]);
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    const { data } = await res.json();
    expect(mockLimit).toHaveBeenCalledWith(4);
    const filterArg = mockFind.mock.calls[0]![0] as Record<string, unknown>;
    expect(filterArg._id).toEqual({
      $nin: [SOURCE_ID, "64b000000000000000000001", "64b000000000000000000002"],
    });
    expect(filterArg).toMatchObject({ category: "dining", isExpired: false });
    expect(data.map((d: { title: string }) => d.title)).toEqual(["Vector hit 1", "Vector hit 2", "10% off at KFC"]);
  });

  it("falls back to category matching when $vectorSearch throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockVectorSearch.mockRejectedValue(new Error("index offers_vector not found"));
    const res = await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ merchant: "KFC", category: "dining" });
    expect(mockFind.mock.calls[0]![0]).toMatchObject({ _id: { $ne: SOURCE_ID }, category: "dining" });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("falls back to category matching when the source has no embedding", async () => {
    mockFindByIdLean.mockResolvedValue(makeSourceOffer());
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockVectorSearch).not.toHaveBeenCalled();
    expect(mockFind).toHaveBeenCalledWith(expect.objectContaining({ category: "dining", isExpired: false }));
  });

  it.each([
    ["another embedding model", { embeddingModel: "openai/text-embedding-3-small" }],
    ["another dimension", { embeddingDims: 1536 }],
    ["a vector of the wrong length", { embedding: VECTOR.slice(0, 10) }],
  ])("does not vector-search when the source vector is from %s", async (_label, overrides) => {
    mockFindByIdLean.mockResolvedValue(embeddedSource(overrides));
    await GET(makeRequest(SOURCE_ID), makeParams(SOURCE_ID));
    expect(mockVectorSearch).not.toHaveBeenCalled();
    expect(mockFind).toHaveBeenCalled();
  });
});
