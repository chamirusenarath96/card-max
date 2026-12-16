/**
 * Unit tests for scripts/migrate-087-vector-index.ts
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 2, §3)
 *
 * Mocks connectDb/disconnectDb and the Offer model's search-index helpers,
 * so no real MongoDB/Atlas connection is made.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

const { mockConnectDb, mockDisconnectDb, mockList, mockCreate, mockUpdate } = vi.hoisted(() => ({
  mockConnectDb: vi.fn().mockResolvedValue(undefined),
  mockDisconnectDb: vi.fn().mockResolvedValue(undefined),
  mockList: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock("../crawler/utils/db", () => ({ connectDb: mockConnectDb, disconnectDb: mockDisconnectDb }));
vi.mock("../src/lib/models/offer.model", () => ({
  OfferModel: { listSearchIndexes: mockList, createSearchIndex: mockCreate, updateSearchIndex: mockUpdate },
}));

import { ensureVectorIndex, main } from "./migrate-087-vector-index";
import { OFFER_VECTOR_INDEX } from "../src/lib/search/vectorSearch";

const DEFINITION = JSON.parse(JSON.stringify(OFFER_VECTOR_INDEX.definition));
const ORIGINAL_URI = process.env.MONGODB_URI;

describe("migrate-087-vector-index", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    process.env.MONGODB_URI = "mongodb://test";
  });
  afterAll(() => {
    process.env.MONGODB_URI = ORIGINAL_URI;
  });

  it("creates the vectorSearch index when it does not exist", async () => {
    mockList.mockResolvedValue([{ name: "offers_search", latestDefinition: {} }]);
    await expect(ensureVectorIndex()).resolves.toBe("created");
    expect(mockCreate).toHaveBeenCalledWith({ name: "offers_vector", type: "vectorSearch", definition: DEFINITION });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("is a no-op when the index exists with the same definition (fields in any order)", async () => {
    const reordered = { fields: [...DEFINITION.fields].reverse() };
    mockList.mockResolvedValue([{ name: "offers_vector", latestDefinition: reordered }]);
    await expect(ensureVectorIndex()).resolves.toBe("unchanged");
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("updates the index in place when its definition differs", async () => {
    const old = { fields: [{ type: "vector", path: "embedding", numDimensions: 3072, similarity: "cosine" }] };
    mockList.mockResolvedValue([{ name: "offers_vector", latestDefinition: old }]);
    await expect(ensureVectorIndex()).resolves.toBe("updated");
    expect(mockUpdate).toHaveBeenCalledWith("offers_vector", DEFINITION);
  });

  it("main() connects, ensures the index and always disconnects", async () => {
    mockList.mockRejectedValue(new Error("Atlas unavailable"));
    await expect(main()).rejects.toThrow("Atlas unavailable");
    expect(mockConnectDb).toHaveBeenCalledWith("mongodb://test");
    expect(mockDisconnectDb).toHaveBeenCalled();
  });
});
