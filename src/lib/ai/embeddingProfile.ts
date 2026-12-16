/**
 * The one pinned embedding profile for offers and search queries.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision §1, §1a; AC13)
 *
 * Every embedding call — offer documents (crawler enrichment) and user queries
 * (search, Stage 4) — goes through this module. Model and dimension are
 * constants. There is deliberately **no fallback** to another embedding model
 * or dimension: vectors are only comparable when the same model + dimension
 * produced them, so a fallback would silently return meaningless results.
 * On any failure this throws an `EmbeddingError`; the caller degrades (skip the
 * offer / keyword-only search).
 *
 * Transport today is `@google/genai` with the existing `GEMINI_API_KEY`. When
 * the model router (#238) lands, only `createGeminiEmbeddingTransport` is
 * swapped for the gateway — same model id, same dims — so stored vectors stay
 * valid.
 */
import { GoogleGenAI } from "@google/genai";

/** Profile id stored on every vector (`embeddingModel`). Gateway-style `provider/model`. */
export const EMBEDDING_PROFILE_ID = "google/gemini-embedding-001";
/** Model name as the Gemini API expects it. */
export const EMBEDDING_PROVIDER_MODEL = "gemini-embedding-001";
/** Matryoshka-truncated output dimension. Must equal the vector index's `numDimensions`. */
export const EMBEDDING_DIMS = 768;
/** Gemini batch embed accepts up to 100 contents per request. */
export const EMBEDDING_BATCH_SIZE = 100;

export type EmbeddingKind = "document" | "query";

export type EmbeddingErrorCode =
  /** 429 / RESOURCE_EXHAUSTED — see `quotaScope` / `retryAfterMs` (spec 101). */
  | "quota"
  /** Any other provider/network failure. */
  | "provider"
  /** Provider answered, but not with `n × EMBEDDING_DIMS` finite numbers. */
  | "invalid_response"
  /** Missing API key. */
  | "config";

/** Which free-tier window a 429 hit (spec 101 AC8). */
export type QuotaScope = "minute" | "day" | "unknown";

export interface EmbeddingErrorOptions {
  cause?: unknown;
  /** For `quota`: how long the provider asked us to wait, when it said. */
  retryAfterMs?: number;
  /** For `quota`: per-minute vs per-day limit. */
  quotaScope?: QuotaScope;
}

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly retryAfterMs?: number;
  readonly quotaScope?: QuotaScope;

  constructor(code: EmbeddingErrorCode, message: string, options: EmbeddingErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EmbeddingError";
    this.code = code;
    this.retryAfterMs = options.retryAfterMs;
    this.quotaScope = options.quotaScope;
  }
}

/**
 * Reads the retry delay and quota window out of a Gemini 429 message, e.g.
 * `"retryDelay":"12s"`, `Please retry in 12.206862925s.`,
 * `"quotaId":"EmbedContentRequestsPerMinutePerUserPerProjectPerModel-FreeTier"`.
 * Spec 101 AC8.
 */
export function parseQuotaDetails(message: string): { retryAfterMs?: number; quotaScope: QuotaScope } {
  const delay =
    /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message) ?? /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  const retryAfterMs = delay ? Math.ceil(Number(delay[1]) * 1000) : undefined;
  const quotaScope: QuotaScope = /PerDay/i.test(message)
    ? "day"
    : /PerMinute/i.test(message)
      ? "minute"
      : "unknown";
  return { retryAfterMs, quotaScope };
}

/** Minimal shape of the `@google/genai` client this module needs (injectable in tests). */
export interface GeminiEmbedClient {
  models: {
    embedContent(params: {
      model: string;
      contents: string[];
      config?: { taskType?: string; outputDimensionality?: number };
    }): Promise<{ embeddings?: { values?: number[] }[] }>;
  };
}

/** Embeds one batch (≤ EMBEDDING_BATCH_SIZE texts) and returns raw vectors. */
export type EmbeddingTransport = (texts: string[], kind: EmbeddingKind) => Promise<number[][]>;

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  if (e.status === 429 || e.code === 429) return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(msg);
}

export function createGeminiEmbeddingTransport(client: GeminiEmbedClient): EmbeddingTransport {
  return async (texts, kind) => {
    const res = await client.models.embedContent({
      model: EMBEDDING_PROVIDER_MODEL,
      contents: texts,
      config: {
        taskType: kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
        outputDimensionality: EMBEDDING_DIMS,
      },
    });
    return (res.embeddings ?? []).map((e) => e.values ?? []);
  };
}

let defaultTransport: EmbeddingTransport | undefined;

function getDefaultTransport(): EmbeddingTransport {
  if (!defaultTransport) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new EmbeddingError("config", "GEMINI_API_KEY is required for embeddings");
    }
    defaultTransport = createGeminiEmbeddingTransport(new GoogleGenAI({ apiKey }));
  }
  return defaultTransport;
}

function assertVectors(vectors: number[][], expected: number): void {
  const ok =
    vectors.length === expected &&
    vectors.every((v) => v.length === EMBEDDING_DIMS && v.every((x) => Number.isFinite(x)));
  if (!ok) {
    throw new EmbeddingError(
      "invalid_response",
      `Embedding response mismatch: expected ${expected} × ${EMBEDDING_DIMS}, got ${vectors.length} vector(s)`
    );
  }
}

async function embed(
  texts: string[],
  kind: EmbeddingKind,
  transport: EmbeddingTransport
): Promise<number[][]> {
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBEDDING_BATCH_SIZE);
    let vectors: number[][];
    try {
      vectors = await transport(batch, kind);
    } catch (err) {
      if (err instanceof EmbeddingError) throw err;
      const message = `Embedding provider call failed: ${(err as Error)?.message ?? String(err)}`;
      if (isQuotaError(err)) {
        throw new EmbeddingError("quota", message, { cause: err, ...parseQuotaDetails(message) });
      }
      throw new EmbeddingError("provider", message, { cause: err });
    }
    assertVectors(vectors, batch.length);
    out.push(...vectors);
  }
  return out;
}

/** Embeds offer texts (`RETRIEVAL_DOCUMENT`). Throws `EmbeddingError` on any failure. */
export async function embedDocuments(
  texts: string[],
  transport: EmbeddingTransport = getDefaultTransport()
): Promise<number[][]> {
  if (texts.length === 0) return [];
  return embed(texts, "document", transport);
}

/** Embeds one search query (`RETRIEVAL_QUERY`). Throws `EmbeddingError` on any failure. */
export async function embedQuery(
  text: string,
  transport: EmbeddingTransport = getDefaultTransport()
): Promise<number[]> {
  const [vector] = await embed([text], "query", transport);
  return vector;
}

/** Test hook: forget the lazily created default transport. */
export function resetEmbeddingTransportForTests(): void {
  defaultTransport = undefined;
}
