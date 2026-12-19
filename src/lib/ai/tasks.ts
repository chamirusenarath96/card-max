/**
 * Task routing config for the shared AI model router.
 * Spec: specs/features/100-model-router-ai-gateway.md (AC1, AC11)
 *
 * One entry per task. Adding a task (e.g. `agent` for spec 088) is one new
 * entry here and no other code change. The map is validated by Zod when this
 * module loads, so a bad entry fails at startup, not on the first call.
 *
 * Model ids use the AI Gateway `provider/model` form. `fallbacks` are sent, in
 * order, as `providerOptions.gateway.models`. The embedding profile is NOT a
 * task: it lives in `embeddingProfile.ts` and never has fallbacks (087 §1a).
 */
import { z } from "zod";

/** Environment variables the router reads (a plain map, so tests can pass `{}`). */
export type AiEnv = Record<string, string | undefined>;

export const AI_OPERATIONS = ["text", "vision", "rerank"] as const;
export type AiOperation = (typeof AI_OPERATIONS)[number];

/**
 * Models served through the project's Groq key (spec 057's optional second
 * provider). They are text-only here, and dropped from every chain when
 * `GROQ_API_KEY` is unset (AC11).
 */
export const GROQ_BACKED_MODELS: ReadonlySet<string> = new Set(["meta/llama-3.3-70b"]);

/** Reranking models are recognised by id (`cohere/rerank-v3.5`, `voyage/rerank-2.5`, …). */
export function isRerankModel(modelId: string): boolean {
  return /\/rerank/.test(modelId);
}

/** A model that can take image input. Groq-backed and rerank models cannot. */
export function isVisionCapableModel(modelId: string): boolean {
  return !GROQ_BACKED_MODELS.has(modelId) && !isRerankModel(modelId);
}

const ModelIdSchema = z
  .string()
  .regex(/^[a-z0-9-]+\/[a-z0-9][a-z0-9.-]*$/, "model id must be in gateway provider/model form");

export const AiTaskProfileSchema = z
  .object({
    primary: ModelIdSchema,
    fallbacks: z.array(ModelIdSchema),
    timeoutMs: z.number().int().positive().max(120_000),
    maxOutputTokens: z.number().int().positive(),
    operations: z.array(z.enum(AI_OPERATIONS)).min(1),
  })
  .superRefine((profile, ctx) => {
    const chain = [profile.primary, ...profile.fallbacks];
    if (new Set(chain).size !== chain.length) {
      ctx.addIssue({ code: "custom", message: "a model appears more than once in the chain" });
    }
    const ops = new Set(profile.operations);
    if (ops.has("rerank")) {
      if (ops.size > 1) {
        ctx.addIssue({ code: "custom", message: "a rerank task cannot also allow text or vision" });
      }
      for (const m of chain) {
        if (!isRerankModel(m)) ctx.addIssue({ code: "custom", message: `${m} is not a reranking model` });
      }
      return;
    }
    for (const m of chain) {
      if (isRerankModel(m)) ctx.addIssue({ code: "custom", message: `${m} is a reranking model in a text task` });
    }
    if (ops.has("vision")) {
      for (const m of chain) {
        if (!isVisionCapableModel(m)) {
          ctx.addIssue({ code: "custom", message: `${m} cannot take image input (vision task)` });
        }
      }
    }
  });

export type AiTaskProfile = z.infer<typeof AiTaskProfileSchema>;

export const AiTaskConfigSchema = z.record(z.string().min(1), AiTaskProfileSchema);
export type AiTaskConfig = z.infer<typeof AiTaskConfigSchema>;

/**
 * Initial tasks. Model choices and prices: see spec 100 "Router slice".
 * - `enrich-summary`: cheap text model, Groq Llama as the last spill-over
 *   (replaces the spec-057 Gemini → Groq router once enrichment migrates).
 * - `enrich-vision`: image condition extraction; vision-capable models only.
 * - `rag-answer`: spec 087 Stage 5 answers, on gateway credits (2026-12-16).
 * - `rerank`: spec 087 Stage 5 reranking of the fused top ~20.
 */
const RAW_TASKS = {
  "enrich-summary": {
    primary: "google/gemini-2.5-flash-lite",
    fallbacks: ["google/gemini-3.1-flash-lite", "meta/llama-3.3-70b"],
    timeoutMs: 30_000,
    maxOutputTokens: 1024,
    operations: ["text"],
  },
  "enrich-vision": {
    primary: "google/gemini-2.5-flash",
    fallbacks: ["google/gemini-2.5-flash-lite"],
    timeoutMs: 60_000,
    maxOutputTokens: 2048,
    operations: ["vision"],
  },
  "rag-answer": {
    primary: "google/gemini-2.5-flash-lite",
    fallbacks: ["google/gemini-3.1-flash-lite"],
    timeoutMs: 15_000,
    maxOutputTokens: 600,
    operations: ["text"],
  },
  rerank: {
    primary: "cohere/rerank-v3.5",
    fallbacks: [],
    timeoutMs: 5_000,
    maxOutputTokens: 1,
    operations: ["rerank"],
  },
} satisfies Record<string, AiTaskProfile>;

export type AiTaskName = keyof typeof RAW_TASKS;

/** Validated at module load: an invalid entry throws at startup (AC1). */
export const AI_TASKS: Record<AiTaskName, AiTaskProfile> = AiTaskConfigSchema.parse(RAW_TASKS) as Record<
  AiTaskName,
  AiTaskProfile
>;

/**
 * The chain a task actually uses under the current environment (AC11): with
 * `GROQ_API_KEY` unset, Groq-backed models are removed; if that removes the
 * primary, the first remaining fallback becomes primary.
 */
export function resolveTaskProfile(
  task: AiTaskName,
  env: AiEnv = process.env,
  config: Record<AiTaskName, AiTaskProfile> = AI_TASKS
): AiTaskProfile {
  const profile = config[task];
  if (env.GROQ_API_KEY) return profile;
  const chain = [profile.primary, ...profile.fallbacks].filter((m) => !GROQ_BACKED_MODELS.has(m));
  if (chain.length === 0) {
    throw new Error(`Task "${task}" has no models left without GROQ_API_KEY`);
  }
  const [primary, ...fallbacks] = chain;
  return { ...profile, primary, fallbacks };
}
