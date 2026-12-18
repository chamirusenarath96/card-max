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
  createGatewayEmbeddingTransport,
  selectEmbeddingTransportKind,
  type EmbedManyFn,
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
    const KEYS = ["GEMINI_API_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"] as const;
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    afterEach(() => {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      resetEmbeddingTransportForTests();
    });

    it("throws a typed config error when neither gateway credentials nor GEMINI_API_KEY are set", async () => {
      for (const k of KEYS) delete process.env[k];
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

describe("AI Gateway transport (spec 100 embeddings slice)", () => {
  it("requests the pinned model with 768 dims, the task type for both Google endpoints, and no SDK retries", async () => {
    const embed = vi.fn<EmbedManyFn>(async ({ values }) => ({ embeddings: values.map(() => vec()) }));
    const transport = createGatewayEmbeddingTransport(embed);

    const out = await embedDocuments(["a", "b"], transport);

    expect(out).toHaveLength(2);
    expect(embed).toHaveBeenCalledTimes(1);
    const args = embed.mock.calls[0][0];
    expect(args.model.modelId).toBe("google/gemini-embedding-001");
    expect(args.values).toEqual(["a", "b"]);
    expect(args.maxRetries).toBe(0);
    const expected = { outputDimensionality: 768, taskType: "RETRIEVAL_DOCUMENT" };
    expect(args.providerOptions).toEqual({ google: expected, vertex: expected });
  });

  it("uses RETRIEVAL_QUERY for query embeddings", async () => {
    const embed = vi.fn<EmbedManyFn>(async ({ values }) => ({ embeddings: values.map(() => vec()) }));

    await embedQuery("cheap pizza", createGatewayEmbeddingTransport(embed));

    expect(embed.mock.calls[0][0].providerOptions.google.taskType).toBe("RETRIEVAL_QUERY");
  });

  it("rejects a full-size 3072-dim vector if the gateway ignores outputDimensionality (no silent mismatch)", async () => {
    const embed = vi.fn<EmbedManyFn>(async ({ values }) => ({
      embeddings: values.map(() => new Array<number>(3072).fill(0.1)),
    }));
    const err = (await embedDocuments(["a"], createGatewayEmbeddingTransport(embed)).catch((e) => e)) as EmbeddingError;
    expect(err.code).toBe("invalid_response");
  });

  it.each([
    ["429 rate limit (statusCode)", { statusCode: 429, message: "Rate limit exceeded" }, "quota", "unknown"],
    ["402 out of credits", { statusCode: 402, message: "Payment required" }, "quota", "day"],
    ["403 budget reached", { statusCode: 403, message: "Team budget exceeded" }, "quota", "day"],
    ["401 bad key", { statusCode: 401, message: "Authentication failed" }, "config", undefined],
    ["403 other", { statusCode: 403, message: "Forbidden by access policy" }, "provider", undefined],
    ["500", { statusCode: 500, message: "Internal server error" }, "provider", undefined],
  ])("maps gateway %s", async (_name, props, code, scope) => {
    const embed = vi.fn<EmbedManyFn>().mockRejectedValue(Object.assign(new Error(props.message), props));
    const err = (await embedDocuments(["a"], createGatewayEmbeddingTransport(embed)).catch((e) => e)) as EmbeddingError;

    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err.code).toBe(code);
    expect(err.quotaScope).toBe(scope);
    expect(embed).toHaveBeenCalledTimes(1);
  });
});

describe("selectEmbeddingTransportKind", () => {
  it.each([
    [{ AI_GATEWAY_API_KEY: "k", GEMINI_API_KEY: "g" }, "gateway"],
    [{ VERCEL_OIDC_TOKEN: "t" }, "gateway"],
    // Vercel Functions: OIDC token comes per request in a header, not process.env
    [{ VERCEL: "1" }, "gateway"],
    [{ VERCEL: "1", GEMINI_API_KEY: "g" }, "gateway"],
    [{ VERCEL: "0", GEMINI_API_KEY: "g" }, "gemini-direct"],
    [{ GEMINI_API_KEY: "g" }, "gemini-direct"],
    [{ AI_GATEWAY_API_KEY: "", GEMINI_API_KEY: "g" }, "gemini-direct"], // unset GitHub secret → ""
    [{}, null],
  ])("%j → %s", (env, kind) => {
    expect(selectEmbeddingTransportKind(env as NodeJS.ProcessEnv)).toBe(kind);
  });
});
