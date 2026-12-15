/**
 * Embedding backfill script — unit tests
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 1, AC3)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { connectDb, disconnectDb, runEmbedding } = vi.hoisted(() => ({
  connectDb: vi.fn(),
  disconnectDb: vi.fn(),
  runEmbedding: vi.fn(),
}));
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));
vi.mock("../crawler/utils/db", () => ({ connectDb, disconnectDb }));
vi.mock("../crawler/enrichment/embedOffers", () => ({ runEmbedding }));

import { main } from "./backfill-087-embeddings";

describe("backfill-087-embeddings", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    connectDb.mockReset().mockResolvedValue(undefined);
    disconnectDb.mockReset().mockResolvedValue(undefined);
    runEmbedding.mockReset().mockResolvedValue({ candidates: 2, stale: 2, embedded: 2, failed: 0, halted: false });
    process.env.MONGODB_URI = "mongodb://localhost/test";
    process.env.GEMINI_API_KEY = "test-key";
  });
  afterEach(() => {
    delete process.env.MONGODB_URI;
    delete process.env.GEMINI_API_KEY;
    vi.restoreAllMocks();
  });

  it("returns 1 without connecting when a required env var is missing", async () => {
    delete process.env.GEMINI_API_KEY;
    expect(await main()).toBe(1);
    expect(connectDb).not.toHaveBeenCalled();
  });

  it("runs the shared embedding step and disconnects", async () => {
    expect(await main()).toBe(0);
    expect(runEmbedding).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalled();
  });

  it("disconnects even when the embedding step throws", async () => {
    runEmbedding.mockRejectedValue(new Error("boom"));
    await expect(main()).rejects.toThrow("boom");
    expect(disconnectDb).toHaveBeenCalled();
  });
});
