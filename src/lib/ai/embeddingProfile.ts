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
 * Transport (spec 100 embeddings slice, owner decision 2026-12-16): Vercel AI
 * Gateway, paid from gateway credits (no BYOK), with a team budget cap as the
 * hard ceiling. Auth is `AI_GATEWAY_API_KEY`, or the Vercel OIDC token when
 * running on Vercel. The direct `@google/genai` transport (`GEMINI_API_KEY`)
 * is used only when no gateway credentials are configured. That choice is made
 * from configuration at startup, never as a retry after a failure, and both
 * request the same model and dims, so stored vectors stay valid either way.
 */
import { GoogleGenAI } from "@google/genai";
import { embedMany, gateway } from "ai";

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

function statusOf(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: unknown; code?: unknown; statusCode?: unknown };
  for (const v of [e.statusCode, e.status, e.code]) if (typeof v === "number") return v;
  return undefined;
}

function messageOf(err: unknown): string {
  return err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
    ? (err as { message: string }).message
    : "";
}

function isQuotaError(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 429 || status === 402) return true;
  return /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(messageOf(err));
}

/**
 * Gateway budget cap reached or credits used up (402, or a 403 that says so).
 * Nothing more can be spent this period, so treat it like a daily quota: halt.
 */
function isSpendLimitError(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 402) return true;
  return status === 403 && /budget|credit|quota|spend/i.test(messageOf(err));
}

/** Gateway rejected our credentials: no point retrying (treated as `config`). */
function isAuthError(err: unknown): boolean {
  return statusOf(err) === 401;
}

/** The `embedMany` call shape this module uses (injectable in tests). */
export type EmbedManyFn = (args: {
  model: ReturnType<typeof gateway.embeddingModel>;
  values: string[];
  maxRetries: number;
  providerOptions: Record<string, Record<string, string | number>>;
}) => Promise<{ embeddings: number[][] }>;

/**
 * AI Gateway transport. The gateway can serve this model from Google AI or
 * Vertex, so the same `outputDimensionality`/`taskType` goes to both. The SDK's
 * own retries are off (`maxRetries: 0`): pacing and 429 handling live in the
 * embedding job (spec 101), so one call here is one request.
 */
export function createGatewayEmbeddingTransport(
  embed: EmbedManyFn = embedMany as unknown as EmbedManyFn
): EmbeddingTransport {
  return async (texts, kind) => {
    const options = {
      outputDimensionality: EMBEDDING_DIMS,
      taskType: kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
    };
    const { embeddings } = await embed({
      model: gateway.embeddingModel(EMBEDDING_PROFILE_ID),
      values: texts,
      maxRetries: 0,
      providerOptions: { google: options, vertex: options },
    });
    return embeddings;
  };
}

export type EmbeddingTransportKind = "gateway" | "gemini-direct";

/**
 * Which transport the current configuration selects, or null when none is
 * configured: the gateway when `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN` is
 * set or the code runs on Vercel, otherwise the direct Gemini API when
 * `GEMINI_API_KEY` is set.
 *
 * On Vercel Functions the OIDC token is not in `process.env` at runtime: it
 * arrives per request in the `x-vercel-oidc-token` header, which `@vercel/oidc`
 * (used by the `ai` gateway provider) reads from the request context. So
 * `VERCEL=1` alone means gateway credentials are available (spec 100).
 */
export function selectEmbeddingTransportKind(env: NodeJS.ProcessEnv = process.env): EmbeddingTransportKind | null {
  if (env.AI_GATEWAY_API_KEY || env.VERCEL_OIDC_TOKEN || env.VERCEL === "1") return "gateway";
  if (env.GEMINI_API_KEY) return "gemini-direct";
  return null;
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
    const kind = selectEmbeddingTransportKind();
    if (kind === "gateway") {
      defaultTransport = createGatewayEmbeddingTransport();
    } else if (kind === "gemini-direct") {
      defaultTransport = createGeminiEmbeddingTransport(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }));
    } else {
      throw new EmbeddingError("config", "AI_GATEWAY_API_KEY (or GEMINI_API_KEY) is required for embeddings");
    }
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
      if (isAuthError(err)) throw new EmbeddingError("config", message, { cause: err });
      if (isSpendLimitError(err)) {
        throw new EmbeddingError("quota", message, { cause: err, quotaScope: "day" });
      }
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
