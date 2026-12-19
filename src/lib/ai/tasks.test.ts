/**
 * Task routing config — unit tests
 * Spec: specs/features/100-model-router-ai-gateway.md (AC1, AC11)
 */
import { describe, it, expect } from "vitest";
import {
  AI_TASKS,
  AiTaskConfigSchema,
  AiTaskProfileSchema,
  GROQ_BACKED_MODELS,
  isRerankModel,
  isVisionCapableModel,
  resolveTaskProfile,
  type AiEnv,
  type AiTaskName,
  type AiTaskProfile,
} from "./tasks";

const TASKS: AiTaskName[] = ["enrich-summary", "enrich-vision", "rag-answer", "rerank"];

const valid: AiTaskProfile = {
  primary: "google/gemini-2.5-flash-lite",
  fallbacks: ["google/gemini-3.1-flash-lite"],
  timeoutMs: 10_000,
  maxOutputTokens: 500,
  operations: ["text"],
};

describe("AI_TASKS (AC1)", () => {
  it("defines the four initial tasks, each with every field", () => {
    expect(Object.keys(AI_TASKS).sort()).toEqual([...TASKS].sort());
    for (const name of TASKS) {
      const t = AI_TASKS[name];
      expect(t.primary).toMatch(/^[a-z0-9-]+\/.+/);
      expect(Array.isArray(t.fallbacks)).toBe(true);
      expect(t.timeoutMs).toBeGreaterThan(0);
      expect(t.maxOutputTokens).toBeGreaterThan(0);
      expect(t.operations.length).toBeGreaterThan(0);
    }
  });

  it("rag-answer uses the models chosen on 2026-12-16", () => {
    expect(AI_TASKS["rag-answer"].primary).toBe("google/gemini-2.5-flash-lite");
    expect(AI_TASKS["rag-answer"].fallbacks).toEqual(["google/gemini-3.1-flash-lite"]);
  });

  it("assigns the right operation to each task", () => {
    expect(AI_TASKS["enrich-summary"].operations).toEqual(["text"]);
    expect(AI_TASKS["enrich-vision"].operations).toEqual(["vision"]);
    expect(AI_TASKS["rag-answer"].operations).toEqual(["text"]);
    expect(AI_TASKS.rerank.operations).toEqual(["rerank"]);
  });

  it("the whole config re-validates", () => {
    expect(AiTaskConfigSchema.safeParse(AI_TASKS).success).toBe(true);
  });
});

describe("AiTaskProfileSchema validation (AC1)", () => {
  it("accepts a valid profile", () => {
    expect(AiTaskProfileSchema.safeParse(valid).success).toBe(true);
  });

  it("rejects a missing primary", () => {
    const rest: Partial<typeof valid> = { ...valid };
    delete rest.primary;
    expect(AiTaskProfileSchema.safeParse(rest).success).toBe(false);
  });

  it.each([0, -5, 1.5, 999_999])("rejects a bad timeoutMs (%s)", (timeoutMs) => {
    expect(AiTaskProfileSchema.safeParse({ ...valid, timeoutMs }).success).toBe(false);
  });

  it("rejects a model id not in provider/model form", () => {
    expect(AiTaskProfileSchema.safeParse({ ...valid, primary: "gemini-flash" }).success).toBe(false);
  });

  it("rejects an empty operations list and unknown operations", () => {
    expect(AiTaskProfileSchema.safeParse({ ...valid, operations: [] }).success).toBe(false);
    expect(AiTaskProfileSchema.safeParse({ ...valid, operations: ["agent"] }).success).toBe(false);
  });

  it("rejects a duplicate model in the chain", () => {
    expect(AiTaskProfileSchema.safeParse({ ...valid, fallbacks: [valid.primary] }).success).toBe(false);
  });

  it("rejects a text-only (Groq) model in a vision task", () => {
    const r = AiTaskProfileSchema.safeParse({
      ...valid,
      operations: ["vision"],
      fallbacks: ["meta/llama-3.3-70b"],
    });
    expect(r.success).toBe(false);
  });

  it("rejects a non-rerank model in a rerank task and a rerank model in a text task", () => {
    expect(AiTaskProfileSchema.safeParse({ ...valid, operations: ["rerank"] }).success).toBe(false);
    expect(AiTaskProfileSchema.safeParse({ ...valid, fallbacks: ["cohere/rerank-v3.5"] }).success).toBe(false);
  });

  it("rejects a rerank task that also allows text", () => {
    const r = AiTaskProfileSchema.safeParse({
      ...valid,
      primary: "cohere/rerank-v3.5",
      fallbacks: [],
      operations: ["rerank", "text"],
    });
    expect(r.success).toBe(false);
  });

  it("allows adding a new task with one entry (e.g. agent, spec 088)", () => {
    const config = { ...AI_TASKS, agent: { ...valid, timeoutMs: 20_000 } };
    expect(AiTaskConfigSchema.safeParse(config).success).toBe(true);
  });
});

describe("model capability helpers", () => {
  it("recognises rerank and vision-capable models", () => {
    expect(isRerankModel("cohere/rerank-v3.5")).toBe(true);
    expect(isRerankModel("google/gemini-2.5-flash")).toBe(false);
    expect(isVisionCapableModel("google/gemini-2.5-flash")).toBe(true);
    expect(isVisionCapableModel("meta/llama-3.3-70b")).toBe(false);
    expect(isVisionCapableModel("cohere/rerank-v3.5")).toBe(false);
  });
});

describe("resolveTaskProfile — Groq gating (AC11)", () => {
  const chainOf = (name: AiTaskName, env: AiEnv) => {
    const p = resolveTaskProfile(name, env);
    return [p.primary, ...p.fallbacks];
  };

  it("GROQ_API_KEY unset → no Groq model in any chain", () => {
    for (const name of TASKS) {
      for (const m of chainOf(name, {})) expect(GROQ_BACKED_MODELS.has(m)).toBe(false);
    }
  });

  it("GROQ_API_KEY set → Groq present in enrich-summary, absent from enrich-vision", () => {
    const env = { GROQ_API_KEY: "test-key" };
    expect(chainOf("enrich-summary", env)).toContain("meta/llama-3.3-70b");
    for (const m of chainOf("enrich-vision", env)) expect(GROQ_BACKED_MODELS.has(m)).toBe(false);
  });

  it("promotes the first fallback when the primary is Groq-backed and the key is unset", () => {
    const config = {
      ...AI_TASKS,
      "enrich-summary": { ...valid, primary: "meta/llama-3.3-70b", fallbacks: ["google/gemini-2.5-flash-lite"] },
    };
    const p = resolveTaskProfile("enrich-summary", {}, config);
    expect(p.primary).toBe("google/gemini-2.5-flash-lite");
    expect(p.fallbacks).toEqual([]);
  });

  it("throws when no model remains without the Groq key", () => {
    const config = {
      ...AI_TASKS,
      "enrich-summary": { ...valid, primary: "meta/llama-3.3-70b", fallbacks: [] },
    };
    expect(() => resolveTaskProfile("enrich-summary", {}, config)).toThrow(/no models left/);
  });
});
