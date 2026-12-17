/**
 * Query embeddings for hybrid search, cached by (normalised query, model, dims).
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (§1a, §3 "Query-embedding cache", §4; AC13, AC15, Edge Cases)
 *
 * - The vector always comes from the pinned profile (`embedQuery`); there is
 *   no fallback model, so a failure means `null` and the caller goes
 *   keyword-only (AC13).
 * - A cache hit within the TTL makes no embedding call (AC15). Cache reads and
 *   writes are best-effort: a cache error never fails the search.
 * - Embedding slower than `QUERY_EMBEDDING_TIMEOUT_MS` counts as a failure.
 */
import { QueryEmbeddingSchema } from "../../../specs/data/queryEmbedding.schema";
import { QueryEmbeddingModel, QUERY_EMBEDDING_TTL_SECONDS } from "../models/queryEmbedding.model";
import {
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  embedQuery,
  selectEmbeddingTransportKind,
  type EmbeddingTransport,
} from "../ai/embeddingProfile";

/** Edge Cases: query embedding latency > 1.5 s → keyword-only. */
export const QUERY_EMBEDDING_TIMEOUT_MS = 1500;
/** Longest normalised query that is embedded / cached. */
export const MAX_QUERY_LENGTH = 500;

/** Trim, lower-case, NFKC-normalise and collapse whitespace. */
export function normalizeQuery(query: string): string {
  return query.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_LENGTH);
}

/** Minimal cache interface — the Mongoose model in production, a fake in tests. */
export interface QueryEmbeddingCache {
  get(query: string): Promise<number[] | null>;
  set(query: string, vector: number[]): Promise<void>;
}

/** Cache backed by the `QueryEmbedding` TTL collection. */
export const mongoQueryEmbeddingCache: QueryEmbeddingCache = {
  async get(query) {
    const doc = await QueryEmbeddingModel.findOne({
      query,
      embeddingModel: EMBEDDING_PROFILE_ID,
      embeddingDims: EMBEDDING_DIMS,
    })
      .select("-_id query embeddingModel embeddingDims embedding createdAt")
      .lean();
    if (!doc) return null;
    const parsed = QueryEmbeddingSchema.safeParse(doc);
    if (!parsed.success || parsed.data.embedding.length !== EMBEDDING_DIMS) return null;
    // The TTL monitor runs about once a minute; ignore entries past their TTL.
    const ageMs = Date.now() - parsed.data.createdAt.getTime();
    if (ageMs > QUERY_EMBEDDING_TTL_SECONDS * 1000) return null;
    return parsed.data.embedding;
  },
  async set(query, vector) {
    await QueryEmbeddingModel.updateOne(
      { query, embeddingModel: EMBEDDING_PROFILE_ID, embeddingDims: EMBEDDING_DIMS },
      { $set: { embedding: vector, createdAt: new Date() } },
      { upsert: true },
    );
  },
};

export interface GetQueryEmbeddingOptions {
  cache?: QueryEmbeddingCache;
  /** Injected embedder (tests); defaults to the pinned profile's `embedQuery`. */
  embed?: (text: string, transport?: EmbeddingTransport) => Promise<number[]>;
  timeoutMs?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`query embedding timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Vector for `query` from the cache or the pinned embedding profile, or `null`
 * when it can't be computed in time (caller falls back to keyword-only).
 */
export async function getQueryEmbedding(
  query: string,
  {
    cache = mongoQueryEmbeddingCache,
    embed = embedQuery,
    timeoutMs = QUERY_EMBEDDING_TIMEOUT_MS,
  }: GetQueryEmbeddingOptions = {},
): Promise<number[] | null> {
  const key = normalizeQuery(query);
  if (!key) return null;
  // No embedding credentials (local dev, CI): skip the cache round-trip entirely.
  // Gateway (AI_GATEWAY_API_KEY / VERCEL_OIDC_TOKEN) or GEMINI_API_KEY both count — spec 100.
  if (embed === embedQuery && !selectEmbeddingTransportKind()) return null;

  try {
    const cached = await cache.get(key);
    if (cached) return cached;
  } catch (err) {
    console.warn("[search] query-embedding cache read failed:", (err as Error).message);
  }

  let vector: number[];
  try {
    vector = await withTimeout(embed(key), timeoutMs);
  } catch (err) {
    console.warn("[search] query embedding unavailable, using keyword-only:", (err as Error).message);
    return null;
  }
  if (vector.length !== EMBEDDING_DIMS) return null;

  try {
    await cache.set(key, vector);
  } catch (err) {
    console.warn("[search] query-embedding cache write failed:", (err as Error).message);
  }
  return vector;
}
