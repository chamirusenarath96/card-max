/**
 * Unit tests for the QueryEmbedding cache model (spec 087 Stage 4, AC15).
 */
import { describe, it, expect } from "vitest";
import { QueryEmbeddingModel, QUERY_EMBEDDING_TTL_SECONDS } from "./queryEmbedding.model";

describe("QueryEmbeddingModel", () => {
  it("has a 7-day TTL index on createdAt", () => {
    const indexes = QueryEmbeddingModel.schema.indexes();
    expect(QUERY_EMBEDDING_TTL_SECONDS).toBe(604800);
    expect(indexes).toContainEqual([{ createdAt: 1 }, expect.objectContaining({ expireAfterSeconds: 604800 })]);
  });

  it("keys entries uniquely by (query, embeddingModel, embeddingDims)", () => {
    const indexes = QueryEmbeddingModel.schema.indexes();
    expect(indexes).toContainEqual([
      { query: 1, embeddingModel: 1, embeddingDims: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });

  it("requires the vector and its profile metadata", () => {
    const err = new QueryEmbeddingModel({}).validateSync();
    expect(Object.keys(err?.errors ?? {})).toEqual(
      expect.arrayContaining(["query", "embeddingModel", "embeddingDims"]),
    );
  });
});
