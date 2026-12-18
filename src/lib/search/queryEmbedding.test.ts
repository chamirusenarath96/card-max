/**
 * Unit tests for src/lib/search/queryEmbedding.ts
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Stage 4; AC13 pinned profile / no fallback, AC15 query cache, Edge Cases timeout)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockFindOne, mockUpdateOne } = vi.hoisted(() => ({
  mockFindOne: vi.fn(),
  mockUpdateOne: vi.fn(),
}));

vi.mock("@/lib/models/queryEmbedding.model", () => ({
  QUERY_EMBEDDING_TTL_SECONDS: 7 * 24 * 60 * 60,
  QueryEmbeddingModel: { findOne: mockFindOne, updateOne: mockUpdateOne },
}));

import {
  getQueryEmbedding,
  normalizeQuery,
  mongoQueryEmbeddingCache,
  QUERY_EMBEDDING_TIMEOUT_MS,
  type QueryEmbeddingCache,
} from "./queryEmbedding";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID, EmbeddingError } from "@/lib/ai/embeddingProfile";

const VECTOR = Array.from({ length: EMBEDDING_DIMS }, () => 0.2);

function memoryCache(initial: Record<string, number[]> = {}): QueryEmbeddingCache & { store: Map<string, number[]> } {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (q: string) => store.get(q) ?? null),
    set: vi.fn(async (q: string, v: number[]) => {
      store.set(q, v);
    }),
  };
}

describe("normalizeQuery", () => {
  it("trims, lower-cases and collapses whitespace", () => {
    expect(normalizeQuery("  Cheap   SEAFOOD\tdinner \n")).toBe("cheap seafood dinner");
  });
  it("keeps Sinhala/Tamil text", () => {
    expect(normalizeQuery(" මුහුදු ආහාර ")).toBe("මුහුදු ආහාර");
  });
  it("caps the length", () => {
    expect(normalizeQuery("a".repeat(900))).toHaveLength(500);
  });
});

describe("getQueryEmbedding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // AC15: a repeated query within the TTL makes no embedding call
  it("returns a cached vector without calling the embedder (AC15)", async () => {
    const cache = memoryCache({ "gym membership": VECTOR });
    const embed = vi.fn();
    expect(await getQueryEmbedding("  Gym  Membership ", { cache, embed })).toBe(VECTOR);
    expect(embed).not.toHaveBeenCalled();
  });

  it("embeds on a cache miss and stores the vector under the normalised key (AC15)", async () => {
    const cache = memoryCache();
    const embed = vi.fn().mockResolvedValue(VECTOR);
    expect(await getQueryEmbedding("Fried Chicken", { cache, embed })).toBe(VECTOR);
    expect(embed).toHaveBeenCalledWith("fried chicken");
    expect(cache.store.get("fried chicken")).toBe(VECTOR);

    // second call is a hit
    await getQueryEmbedding("fried chicken", { cache, embed });
    expect(embed).toHaveBeenCalledTimes(1);
  });

  // AC13: no fallback model — a typed error means keyword-only (null)
  it("returns null on an EmbeddingError and does not cache (AC13)", async () => {
    const cache = memoryCache();
    const embed = vi.fn().mockRejectedValue(new EmbeddingError("quota", "429"));
    expect(await getQueryEmbedding("pizza", { cache, embed })).toBeNull();
    expect(embed).toHaveBeenCalledTimes(1);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("treats a slow embedding as a failure (> timeout → null)", async () => {
    vi.useFakeTimers();
    try {
      const embed = vi.fn(() => new Promise<number[]>((resolve) => setTimeout(() => resolve(VECTOR), 5000)));
      const pending = getQueryEmbedding("pizza", { cache: memoryCache(), embed });
      await vi.advanceTimersByTimeAsync(QUERY_EMBEDDING_TIMEOUT_MS + 1);
      expect(await pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a vector of the wrong dimension", async () => {
    const embed = vi.fn().mockResolvedValue([0.1, 0.2]);
    expect(await getQueryEmbedding("pizza", { cache: memoryCache(), embed })).toBeNull();
  });

  it("still embeds when the cache read fails, and ignores cache write failures", async () => {
    const cache: QueryEmbeddingCache = {
      get: vi.fn().mockRejectedValue(new Error("db down")),
      set: vi.fn().mockRejectedValue(new Error("db down")),
    };
    const embed = vi.fn().mockResolvedValue(VECTOR);
    expect(await getQueryEmbedding("pizza", { cache, embed })).toBe(VECTOR);
  });

  it("returns null for a blank query without touching cache or embedder", async () => {
    const cache = memoryCache();
    const embed = vi.fn();
    expect(await getQueryEmbedding("   ", { cache, embed })).toBeNull();
    expect(cache.get).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  describe("default embedder without embedding credentials", () => {
    const KEYS = ["GEMINI_API_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN", "VERCEL"] as const;
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    afterEach(() => {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    it("skips straight to keyword-only", async () => {
      for (const k of KEYS) delete process.env[k];
      const cache = memoryCache();
      expect(await getQueryEmbedding("pizza", { cache })).toBeNull();
      expect(cache.get).not.toHaveBeenCalled();
    });
    it("does not skip when only gateway credentials are set (spec 100)", async () => {
      for (const k of KEYS) delete process.env[k];
      process.env.AI_GATEWAY_API_KEY = "vck_test";
      const cache = memoryCache({ pizza: new Array<number>(768).fill(0.1) });
      expect(await getQueryEmbedding("pizza", { cache })).toHaveLength(768);
      expect(cache.get).toHaveBeenCalled();
    });
    it("does not skip on Vercel, where the OIDC token comes per request (spec 100)", async () => {
      for (const k of KEYS) delete process.env[k];
      process.env.VERCEL = "1";
      const cache = memoryCache({ pizza: new Array<number>(768).fill(0.1) });
      expect(await getQueryEmbedding("pizza", { cache })).toHaveLength(768);
      expect(cache.get).toHaveBeenCalled();
    });
  });
});

describe("mongoQueryEmbeddingCache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function findOneReturning(doc: unknown) {
    mockFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(doc) }) });
  }

  it("looks up by (query, profile model, dims)", async () => {
    findOneReturning({
      query: "pizza",
      embeddingModel: EMBEDDING_PROFILE_ID,
      embeddingDims: EMBEDDING_DIMS,
      embedding: VECTOR,
      createdAt: new Date(),
    });
    expect(await mongoQueryEmbeddingCache.get("pizza")).toEqual(VECTOR);
    expect(mockFindOne).toHaveBeenCalledWith({
      query: "pizza",
      embeddingModel: EMBEDDING_PROFILE_ID,
      embeddingDims: EMBEDDING_DIMS,
    });
  });

  it("ignores a miss, a malformed doc, a wrong-size vector and an entry past its TTL", async () => {
    findOneReturning(null);
    expect(await mongoQueryEmbeddingCache.get("x")).toBeNull();

    findOneReturning({ query: "x", embedding: "nope" });
    expect(await mongoQueryEmbeddingCache.get("x")).toBeNull();

    const doc = { query: "x", embeddingModel: EMBEDDING_PROFILE_ID, embeddingDims: EMBEDDING_DIMS, createdAt: new Date() };
    findOneReturning({ ...doc, embedding: [0.1] });
    expect(await mongoQueryEmbeddingCache.get("x")).toBeNull();

    findOneReturning({ ...doc, embedding: VECTOR, createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) });
    expect(await mongoQueryEmbeddingCache.get("x")).toBeNull();
  });

  it("upserts the vector with a fresh createdAt (TTL restarts)", async () => {
    mockUpdateOne.mockResolvedValue({});
    await mongoQueryEmbeddingCache.set("pizza", VECTOR);
    const [filter, update, opts] = mockUpdateOne.mock.calls[0]!;
    expect(filter).toEqual({ query: "pizza", embeddingModel: EMBEDDING_PROFILE_ID, embeddingDims: EMBEDDING_DIMS });
    expect(update.$set.embedding).toBe(VECTOR);
    expect(update.$set.createdAt).toBeInstanceOf(Date);
    expect(opts).toEqual({ upsert: true });
  });
});
