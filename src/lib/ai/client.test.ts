/**
 * Shared AI model router — unit tests (gateway mocked via an injected driver)
 * Spec: specs/features/100-model-router-ai-gateway.md (AC2–AC6, AC10, AC15)
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

vi.mock("./embeddingProfile", () => ({
  embedDocuments: vi.fn(async (texts: string[]) => texts.map(() => [0.1])),
  embedQuery: vi.fn(async () => [0.2]),
}));

import {
  classifyAiError,
  createGatewayDriver,
  defaultAiLogger,
  embed,
  generateFromImage,
  generateText,
  hasGatewayCredentials,
  rerank,
  resetAiDriverForTests,
  resolveModelUsed,
  type AiCallLog,
  type AiDriver,
} from "./client";
import {
  AiConfigError,
  AiOperationNotAllowedError,
  AiProviderError,
  AiQuotaError,
  AiTimeoutError,
} from "./errors";
import { AI_TASKS } from "./tasks";
import { embedDocuments, embedQuery } from "./embeddingProfile";

const ENV = { AI_GATEWAY_API_KEY: "test-gateway-key" };

function fakeDriver(overrides: Partial<AiDriver> = {}) {
  const driver: AiDriver = {
    text: vi.fn(async () => ({
      text: "answer",
      modelId: "google/gemini-2.5-flash-lite",
      usage: { inputTokens: 12, outputTokens: 34 },
    })),
    rerank: vi.fn(async () => ({
      ranking: [
        { index: 1, score: 0.9 },
        { index: 0, score: 0.4 },
      ],
      modelId: "cohere/rerank-v3.5",
    })),
    ...overrides,
  };
  return driver;
}

function collector() {
  const lines: AiCallLog[] = [];
  return { lines, log: (l: AiCallLog) => lines.push(l) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAiDriverForTests();
});

describe("generateText — routing (AC2)", () => {
  it("sends the primary and ordered fallbacks for the task", async () => {
    const driver = fakeDriver();
    const { log } = collector();
    const res = await generateText("rag-answer", { system: "sys", prompt: "q?" }, { driver, env: ENV, log });

    expect(driver.text).toHaveBeenCalledTimes(1);
    const req = vi.mocked(driver.text).mock.calls[0][0];
    expect(req.primary).toBe("google/gemini-2.5-flash-lite");
    expect(req.fallbacks).toEqual(["google/gemini-3.1-flash-lite"]);
    expect(req.maxOutputTokens).toBe(AI_TASKS["rag-answer"].maxOutputTokens);
    expect(req.system).toBe("sys");
    expect(req.messages).toEqual([{ role: "user", content: "q?" }]);
    expect(req.abortSignal).toBeInstanceOf(AbortSignal);

    expect(res).toEqual({
      text: "answer",
      modelUsed: "google/gemini-2.5-flash-lite",
      fallbackUsed: false,
      usage: { inputTokens: 12, outputTokens: 34 },
    });
  });

  it("accepts a plain string prompt and explicit messages", async () => {
    const driver = fakeDriver();
    await generateText("rag-answer", "hello", { driver, env: ENV, log: () => {} });
    expect(vi.mocked(driver.text).mock.calls[0][0].messages).toEqual([{ role: "user", content: "hello" }]);

    const messages = [{ role: "user" as const, content: "a" }];
    await generateText("rag-answer", { messages }, { driver, env: ENV, log: () => {} });
    expect(vi.mocked(driver.text).mock.calls[1][0].messages).toBe(messages);
  });

  it("drops Groq-backed fallbacks when GROQ_API_KEY is unset (AC11)", async () => {
    const driver = fakeDriver();
    await generateText("enrich-summary", "x", { driver, env: ENV, log: () => {} });
    expect(vi.mocked(driver.text).mock.calls[0][0].fallbacks).toEqual(["google/gemini-3.1-flash-lite"]);

    await generateText("enrich-summary", "x", { driver, env: { ...ENV, GROQ_API_KEY: "g" }, log: () => {} });
    expect(vi.mocked(driver.text).mock.calls[1][0].fallbacks).toContain("meta/llama-3.3-70b");
  });
});

describe("generateText — fallback (AC3)", () => {
  it("a fallback answer succeeds and is logged with fallbackUsed true", async () => {
    const driver = fakeDriver({
      text: vi.fn(async () => ({ text: "from fallback", modelId: "gemini-3.1-flash-lite", usage: {} })),
    });
    const { lines, log } = collector();
    const res = await generateText("rag-answer", "q", { driver, env: ENV, log });

    expect(res.text).toBe("from fallback");
    expect(res.modelUsed).toBe("google/gemini-3.1-flash-lite");
    expect(res.fallbackUsed).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ fallbackUsed: true, modelUsed: "google/gemini-3.1-flash-lite" });
  });
});

describe("operation guard (AC4)", () => {
  it("generateFromImage on a text task throws before any network call", async () => {
    const driver = fakeDriver();
    await expect(
      generateFromImage("rag-answer", { data: "aGVsbG8=", mediaType: "image/png" }, "read", { driver, env: ENV })
    ).rejects.toBeInstanceOf(AiOperationNotAllowedError);
    expect(driver.text).not.toHaveBeenCalled();
  });

  it("generateText on the rerank task and rerank on a text task are refused", async () => {
    const driver = fakeDriver();
    await expect(generateText("rerank", "q", { driver, env: ENV })).rejects.toBeInstanceOf(
      AiOperationNotAllowedError
    );
    await expect(rerank("rag-answer", "q", ["a"], { driver, env: ENV })).rejects.toBeInstanceOf(
      AiOperationNotAllowedError
    );
    await expect(rerank("rag-answer", "q", [], { driver, env: ENV })).rejects.toBeInstanceOf(
      AiOperationNotAllowedError
    );
    expect(driver.text).not.toHaveBeenCalled();
    expect(driver.rerank).not.toHaveBeenCalled();
  });

  it("the guard runs even without gateway credentials", async () => {
    await expect(
      generateFromImage("rag-answer", { data: "x", mediaType: "image/png" }, "p", { env: {} })
    ).rejects.toBeInstanceOf(AiOperationNotAllowedError);
  });
});

describe("generateFromImage (vision task)", () => {
  it("sends the image and prompt as one user message", async () => {
    const driver = fakeDriver({
      text: vi.fn(async () => ({ text: "conditions", modelId: "google/gemini-2.5-flash", usage: {} })),
    });
    const res = await generateFromImage(
      "enrich-vision",
      { data: "aGVsbG8=", mediaType: "image/jpeg" },
      "extract",
      { driver, env: ENV, log: () => {} }
    );
    const req = vi.mocked(driver.text).mock.calls[0][0];
    expect(req.primary).toBe("google/gemini-2.5-flash");
    expect(req.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "image", image: "aGVsbG8=", mediaType: "image/jpeg" },
        { type: "text", text: "extract" },
      ],
    });
    expect(res).toMatchObject({ text: "conditions", fallbackUsed: false, usage: { inputTokens: null } });
  });
});

describe("timeouts (AC5)", () => {
  beforeEach(() => vi.useFakeTimers());

  it("a call slower than timeoutMs is aborted with AiTimeoutError", async () => {
    let seenSignal: AbortSignal | undefined;
    const driver = fakeDriver({
      text: vi.fn((req) => {
        seenSignal = req.abortSignal;
        return new Promise<never>(() => {});
      }),
    });
    const { lines, log } = collector();
    const pending = generateText("rag-answer", "q", { driver, env: ENV, log });
    const assertion = expect(pending).rejects.toBeInstanceOf(AiTimeoutError);
    await vi.advanceTimersByTimeAsync(AI_TASKS["rag-answer"].timeoutMs + 1);
    await assertion;
    expect(seenSignal?.aborted).toBe(true);
    expect(lines[0].errorType).toBe("timeout");
  });

  it("a driver AbortError is classified as a timeout", () => {
    const err = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(classifyAiError("t", err)).toBeInstanceOf(AiTimeoutError);
  });
});

describe("error classification (AC6)", () => {
  const failWith = (err: unknown) => fakeDriver({ text: vi.fn(async () => Promise.reject(err)) });

  it("429 on every model → AiQuotaError", async () => {
    const err = Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 });
    await expect(
      generateText("rag-answer", "q", { driver: failWith(err), env: ENV, log: () => {} })
    ).rejects.toBeInstanceOf(AiQuotaError);
  });

  it("500 → AiProviderError", async () => {
    const err = Object.assign(new Error("Internal error"), { statusCode: 500 });
    await expect(
      generateText("rag-answer", "q", { driver: failWith(err), env: ENV, log: () => {} })
    ).rejects.toBeInstanceOf(AiProviderError);
  });

  it("budget cap (402, or 403 mentioning budget) → AiQuotaError", () => {
    expect(classifyAiError("t", Object.assign(new Error("payment"), { statusCode: 402 }))).toBeInstanceOf(AiQuotaError);
    expect(
      classifyAiError("t", Object.assign(new Error("Team budget exceeded"), { statusCode: 403 }))
    ).toBeInstanceOf(AiQuotaError);
    expect(classifyAiError("t", Object.assign(new Error("forbidden"), { statusCode: 403 }))).toBeInstanceOf(
      AiProviderError
    );
  });

  it("looks inside RetryError.lastError / errors / cause", () => {
    const inner = Object.assign(new Error("RESOURCE_EXHAUSTED"), { statusCode: 429 });
    expect(classifyAiError("t", Object.assign(new Error("retry"), { lastError: inner }))).toBeInstanceOf(AiQuotaError);
    expect(classifyAiError("t", Object.assign(new Error("retry"), { errors: [inner] }))).toBeInstanceOf(AiQuotaError);
    expect(classifyAiError("t", new Error("wrapped", { cause: inner }))).toBeInstanceOf(AiQuotaError);
  });

  it("401 → AiConfigError; a non-Error value → AiProviderError", () => {
    expect(classifyAiError("t", Object.assign(new Error("unauthorized"), { status: 401 }))).toBeInstanceOf(AiConfigError);
    expect(classifyAiError("t", "boom")).toBeInstanceOf(AiProviderError);
  });

  it("an already-typed error passes through unchanged", () => {
    const typed = new AiQuotaError("t", "x");
    expect(classifyAiError("t", typed)).toBe(typed);
  });
});

describe("log line (AC10)", () => {
  it("has the full shape and never includes prompt text or keys", async () => {
    const driver = fakeDriver();
    const { lines, log } = collector();
    let t = 1000;
    await generateText("rag-answer", { system: "SECRET-SYSTEM", prompt: "SECRET-PROMPT" }, {
      driver,
      env: ENV,
      log,
      now: () => (t += 250),
    });
    expect(lines).toEqual([
      {
        event: "ai_call",
        task: "rag-answer",
        operation: "text",
        requestedModel: "google/gemini-2.5-flash-lite",
        modelUsed: "google/gemini-2.5-flash-lite",
        fallbackUsed: false,
        inputTokens: 12,
        outputTokens: 34,
        latencyMs: 250,
      },
    ]);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain("SECRET-PROMPT");
    expect(serialized).not.toContain("SECRET-SYSTEM");
    expect(serialized).not.toContain(ENV.AI_GATEWAY_API_KEY);
  });

  it("logs errorType and null usage on failure", async () => {
    const driver = fakeDriver({
      text: vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { statusCode: 503 }))),
    });
    const { lines, log } = collector();
    await expect(generateText("rag-answer", "q", { driver, env: ENV, log })).rejects.toThrow();
    expect(lines[0]).toMatchObject({ modelUsed: null, inputTokens: null, outputTokens: null, errorType: "provider" });
  });

  it("missing usage data is logged as null and the call still succeeds", async () => {
    const driver = fakeDriver({ text: vi.fn(async () => ({ text: "ok" })) });
    const { lines, log } = collector();
    const res = await generateText("rag-answer", "q", { driver, env: ENV, log });
    expect(res.text).toBe("ok");
    expect(lines[0]).toMatchObject({ inputTokens: null, outputTokens: null, modelUsed: "google/gemini-2.5-flash-lite" });
  });

  it("the default logger writes one JSON line via console.info", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    const line: AiCallLog = {
      event: "ai_call",
      task: "rag-answer",
      operation: "text",
      requestedModel: "m/a",
      modelUsed: "m/a",
      fallbackUsed: false,
      inputTokens: 1,
      outputTokens: 2,
      latencyMs: 3,
    };
    defaultAiLogger(line);
    expect(spy).toHaveBeenCalledWith(JSON.stringify(line));
  });
});

describe("rerank", () => {
  it("returns the ranking from the rerank task's model", async () => {
    const driver = fakeDriver();
    const res = await rerank("rerank", "cheap dinner", ["a", "b"], { driver, env: ENV, log: () => {}, topN: 2 });
    const req = vi.mocked(driver.rerank).mock.calls[0][0];
    expect(req).toMatchObject({ primary: "cohere/rerank-v3.5", fallbacks: [], query: "cheap dinner", topN: 2 });
    expect(res.ranking[0]).toEqual({ index: 1, score: 0.9 });
    expect(res.fallbackUsed).toBe(false);
  });

  it("no documents → empty ranking without a call", async () => {
    const driver = fakeDriver();
    const res = await rerank("rerank", "q", [], { driver, env: ENV });
    expect(res.ranking).toEqual([]);
    expect(driver.rerank).not.toHaveBeenCalled();
  });
});

describe("gateway credentials (AC15)", () => {
  it("detects the key, the OIDC token and the Vercel runtime", () => {
    expect(hasGatewayCredentials({ AI_GATEWAY_API_KEY: "k" })).toBe(true);
    expect(hasGatewayCredentials({ VERCEL_OIDC_TOKEN: "t" })).toBe(true);
    expect(hasGatewayCredentials({ VERCEL: "1" })).toBe(true);
    expect(hasGatewayCredentials({})).toBe(false);
  });

  it("no credentials → AiConfigError on the first call (import succeeded)", async () => {
    await expect(generateText("rag-answer", "q", { env: {}, log: () => {} })).rejects.toBeInstanceOf(AiConfigError);
  });

  it("creates the gateway driver lazily", () => {
    const driver = createGatewayDriver();
    expect(typeof driver.text).toBe("function");
    expect(typeof driver.rerank).toBe("function");
  });
});

describe("resolveModelUsed", () => {
  const profile = AI_TASKS["rag-answer"];
  it("maps bare or prefixed ids back to the chain, defaulting to primary", () => {
    expect(resolveModelUsed(profile, undefined)).toBe(profile.primary);
    expect(resolveModelUsed(profile, "google/gemini-3.1-flash-lite")).toBe("google/gemini-3.1-flash-lite");
    expect(resolveModelUsed(profile, "gemini-3.1-flash-lite")).toBe("google/gemini-3.1-flash-lite");
    expect(resolveModelUsed(profile, "vertex/gemini-3.1-flash-lite")).toBe("google/gemini-3.1-flash-lite");
    expect(resolveModelUsed(profile, "other-model")).toBe("other-model");
  });
});

describe("embed — pinned profile passthrough", () => {
  it("documents go through embedDocuments, queries through embedQuery", async () => {
    expect(await embed(["a", "b"], { kind: "document" })).toEqual([[0.1], [0.1]]);
    expect(embedDocuments).toHaveBeenCalledWith(["a", "b"]);
    expect(await embed(["q"], { kind: "query" })).toEqual([[0.2]]);
    expect(embedQuery).toHaveBeenCalledWith("q");
  });
});
