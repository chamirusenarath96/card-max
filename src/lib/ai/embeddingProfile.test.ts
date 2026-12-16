/**
 * Pinned embedding profile — unit tests
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (AC13)
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  EMBEDDING_PROVIDER_MODEL,
  EmbeddingError,
  createGeminiEmbeddingTransport,
  embedDocuments,
  embedQuery,
  parseQuotaDetails,
  resetEmbeddingTransportForTests,
  type GeminiEmbedClient,
} from "./embeddingProfile";

const vec = (fill = 0.1) => new Array<number>(EMBEDDING_DIMS).fill(fill);

function fakeClient(impl?: GeminiEmbedClient["models"]["embedContent"]) {
  const embedContent = vi.fn(
    impl ??
      (async ({ contents }: { contents: string[] }) => ({
        embeddings: contents.map(() => ({ values: vec() })),
      }))
  );
  return { client: { models: { embedContent } } as GeminiEmbedClient, embedContent };
}

describe("embedding profile constants", () => {
  it("pins one model and a 768-dim output", () => {
    expect(EMBEDDING_PROFILE_ID).toBe("google/gemini-embedding-001");
    expect(EMBEDDING_PROVIDER_MODEL).toBe("gemini-embedding-001");
    expect(EMBEDDING_DIMS).toBe(768);
    expect(EMBEDDING_BATCH_SIZE).toBe(100);
  });
});

describe("Gemini transport", () => {
  it("embeds documents with RETRIEVAL_DOCUMENT and the pinned model + dims", async () => {
    const { client, embedContent } = fakeClient();
    const out = await embedDocuments(["a", "b"], createGeminiEmbeddingTransport(client));

    expect(out).toHaveLength(2);
    expect(embedContent).toHaveBeenCalledWith({
      model: "gemini-embedding-001",
      contents: ["a", "b"],
      config: { taskType: "RETRIEVAL_DOCUMENT", outputDimensionality: 768 },
    });
  });

  it("embeds a query with RETRIEVAL_QUERY", async () => {
    const { client, embedContent } = fakeClient();
    const out = await embedQuery("cheap seafood", createGeminiEmbeddingTransport(client));

    expect(out).toHaveLength(EMBEDDING_DIMS);
    expect(embedContent.mock.calls[0][0].config).toEqual({
      taskType: "RETRIEVAL_QUERY",
      outputDimensionality: 768,
    });
  });
});

describe("embedDocuments / embedQuery", () => {
  it("splits input into batches of at most EMBEDDING_BATCH_SIZE", async () => {
    const transport = vi.fn(async (texts: string[]) => texts.map(() => vec()));
    const texts = Array.from({ length: 205 }, (_, i) => `offer ${i}`);

    const out = await embedDocuments(texts, transport);

    expect(out).toHaveLength(205);
    expect(transport.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 5]);
  });

  it("returns [] for no input without calling the provider", async () => {
    const transport = vi.fn();
    expect(await embedDocuments([], transport)).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  });

  it("throws a typed quota error on 429 and makes no second attempt with another model", async () => {
    const { client, embedContent } = fakeClient(async () => {
      throw Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 });
    });

    const err = await embedQuery("x", createGeminiEmbeddingTransport(client)).catch((e) => e);

    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as EmbeddingError).code).toBe("quota");
    expect(embedContent).toHaveBeenCalledTimes(1);
    expect(embedContent.mock.calls.every(([p]) => p.model === "gemini-embedding-001")).toBe(true);
  });

  it("maps other provider failures to code 'provider'", async () => {
    const transport = vi.fn().mockRejectedValue(new Error("socket hang up"));
    const err = await embedDocuments(["x"], transport).catch((e) => e);

    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as EmbeddingError).code).toBe("provider");
  });

  it.each([
    ["wrong vector count", async () => [vec()]],
    ["wrong dimension", async (t: string[]) => t.map(() => new Array<number>(3072).fill(0))],
    ["non-finite values", async (t: string[]) => t.map(() => vec(Number.NaN))],
  ])("rejects an invalid response (%s)", async (_name, impl) => {
    const err = await embedDocuments(["a", "b"], vi.fn(impl)).catch((e) => e);

    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as EmbeddingError).code).toBe("invalid_response");
  });

  describe("default transport", () => {
    const saved = process.env.GEMINI_API_KEY;
    afterEach(() => {
      if (saved === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = saved;
      resetEmbeddingTransportForTests();
    });

    it("throws a typed config error when GEMINI_API_KEY is missing", async () => {
      delete process.env.GEMINI_API_KEY;
      resetEmbeddingTransportForTests();

      const err = await Promise.resolve()
        .then(() => embedDocuments(["x"]))
        .catch((e) => e);

      expect(err).toBeInstanceOf(EmbeddingError);
      expect((err as EmbeddingError).code).toBe("config");
    });
  });
});

describe("quota details on 429 (spec 101 AC8)", () => {
  const GEMINI_429 =
    '{"error":{"code":429,"message":"You exceeded your current quota ... Please retry in 12.206862925s.",' +
    '"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"EmbedContentRequestsPerMinutePerUserPerProjectPerModel-FreeTier"},' +
    '{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"12s"}]}}';

  it("parses retryDelay and the per-minute scope from a real Gemini 429", () => {
    expect(parseQuotaDetails(GEMINI_429)).toEqual({ retryAfterMs: 12_000, quotaScope: "minute" });
  });

  it("falls back to 'retry in Ns' when there is no retryDelay field", () => {
    expect(parseQuotaDetails("Please retry in 7.5s.")).toEqual({ retryAfterMs: 7_500, quotaScope: "unknown" });
  });

  it("detects a per-day quota", () => {
    expect(parseQuotaDetails('"quotaId":"EmbedContentRequestsPerDayPerProjectPerModel-FreeTier"').quotaScope).toBe("day");
  });

  it("leaves retryAfterMs undefined when the message has no delay", () => {
    expect(parseQuotaDetails("429 RESOURCE_EXHAUSTED")).toEqual({ retryAfterMs: undefined, quotaScope: "unknown" });
  });

  it("attaches retryAfterMs and quotaScope to the thrown EmbeddingError", async () => {
    const transport = vi.fn().mockRejectedValue(Object.assign(new Error(GEMINI_429), { status: 429 }));
    const err = (await embedDocuments(["x"], transport).catch((e) => e)) as EmbeddingError;

    expect(err.code).toBe("quota");
    expect(err.retryAfterMs).toBe(12_000);
    expect(err.quotaScope).toBe("minute");
  });

  it("keeps the original error as the cause", async () => {
    const cause = new Error("socket hang up");
    const err = (await embedDocuments(["x"], vi.fn().mockRejectedValue(cause)).catch((e) => e)) as EmbeddingError;
    expect(err.cause).toBe(cause);
    expect(err.quotaScope).toBeUndefined();
  });
});
