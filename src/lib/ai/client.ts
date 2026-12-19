/**
 * Shared AI model router: every LLM call goes through Vercel AI Gateway with
 * per-task routing from `tasks.ts`.
 * Spec: specs/features/100-model-router-ai-gateway.md (AC2–AC6, AC10, AC14, AC15)
 *
 * Importable from both `src/` (Vercel functions) and `crawler/` (GitHub
 * Actions via `tsx`): nothing here may import `next/*` (enforced by
 * `noNextImports.test.ts`).
 *
 * - `generateText(task, input)` — text tasks
 * - `generateFromImage(task, image, prompt)` — tasks whose `operations` include `"vision"`
 * - `rerank(task, query, documents)` — tasks whose `operations` include `"rerank"`
 * - `embed(texts, { kind })` — the pinned embedding profile (no fallbacks, ever)
 *
 * The SDK's own retries are off (`maxRetries: 0`): one call is one gateway
 * request, and the gateway walks the fallback chain itself. That keeps spend
 * bounded — the module never retries in a way that could spend past the
 * budget cap.
 */
import { gateway, generateText as aiGenerateText, rerank as aiRerank, type ModelMessage } from "ai";
import { embedDocuments, embedQuery, type EmbeddingKind } from "./embeddingProfile";
import {
  AiConfigError,
  AiError,
  AiOperationNotAllowedError,
  AiProviderError,
  AiQuotaError,
  AiTimeoutError,
} from "./errors";
import { resolveTaskProfile, type AiEnv, type AiOperation, type AiTaskName, type AiTaskProfile } from "./tasks";

// ── Driver (the network boundary; injectable in tests) ──────────────────────

export interface AiImageInput {
  /** Raw bytes, base64 string, or an http(s) URL. */
  data: Uint8Array | string | URL;
  mediaType: string;
}

export interface DriverTextRequest {
  primary: string;
  fallbacks: string[];
  system?: string;
  messages: ModelMessage[];
  maxOutputTokens: number;
  abortSignal: AbortSignal;
}

export interface DriverTextResult {
  text: string;
  /** Model the gateway actually answered with, when it says. */
  modelId?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface DriverRerankRequest {
  primary: string;
  fallbacks: string[];
  query: string;
  documents: string[];
  topN?: number;
  abortSignal: AbortSignal;
}

export interface DriverRerankResult {
  ranking: { index: number; score: number }[];
  modelId?: string;
}

export interface AiDriver {
  text(req: DriverTextRequest): Promise<DriverTextResult>;
  rerank(req: DriverRerankRequest): Promise<DriverRerankResult>;
}

/** Gateway driver built on the AI SDK. */
export function createGatewayDriver(): AiDriver {
  return {
    async text(req) {
      const result = await aiGenerateText({
        model: gateway(req.primary),
        system: req.system,
        messages: req.messages,
        maxOutputTokens: req.maxOutputTokens,
        maxRetries: 0,
        abortSignal: req.abortSignal,
        providerOptions: { gateway: { models: req.fallbacks } },
      });
      return {
        text: result.text,
        modelId: result.response?.modelId,
        usage: { inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens },
      };
    },
    async rerank(req) {
      const result = await aiRerank({
        model: gateway.rerankingModel(req.primary),
        query: req.query,
        documents: req.documents,
        topN: req.topN,
        maxRetries: 0,
        abortSignal: req.abortSignal,
        ...(req.fallbacks.length > 0 ? { providerOptions: { gateway: { models: req.fallbacks } } } : {}),
      });
      return {
        ranking: result.ranking.map((r) => ({ index: r.originalIndex, score: r.score })),
      };
    },
  };
}

/**
 * True when gateway credentials are available: `AI_GATEWAY_API_KEY`, the
 * Vercel OIDC token in env, or running on Vercel (where the token arrives per
 * request — see `selectEmbeddingTransportKind`).
 */
export function hasGatewayCredentials(env: AiEnv = process.env): boolean {
  return Boolean(env.AI_GATEWAY_API_KEY || env.VERCEL_OIDC_TOKEN || env.VERCEL === "1");
}

let defaultDriver: AiDriver | undefined;

function getDefaultDriver(task: string, env: AiEnv): AiDriver {
  if (!hasGatewayCredentials(env)) {
    // AC15: a clear error at first call, never at import.
    throw new AiConfigError(task, "AI_GATEWAY_API_KEY is required (or the Vercel OIDC token on Vercel)");
  }
  defaultDriver ??= createGatewayDriver();
  return defaultDriver;
}

/** Test hook: forget the lazily created default driver. */
export function resetAiDriverForTests(): void {
  defaultDriver = undefined;
}

// ── Logging (AC10) ──────────────────────────────────────────────────────────

export interface AiCallLog {
  event: "ai_call";
  task: string;
  operation: AiOperation;
  requestedModel: string;
  modelUsed: string | null;
  fallbackUsed: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  errorType?: string;
}

export type AiLogger = (line: AiCallLog) => void;

/** One JSON line per call. Never includes prompts, offer text or keys. */
export const defaultAiLogger: AiLogger = (line) => {
  console.info(JSON.stringify(line));
};

// ── Error classification (AC5, AC6) ─────────────────────────────────────────

function collectErrorChain(err: unknown, depth = 0, out: unknown[] = []): unknown[] {
  if (!err || typeof err !== "object" || depth > 4 || out.includes(err)) return out;
  out.push(err);
  const e = err as { lastError?: unknown; errors?: unknown; cause?: unknown };
  collectErrorChain(e.lastError, depth + 1, out);
  if (Array.isArray(e.errors)) for (const inner of e.errors) collectErrorChain(inner, depth + 1, out);
  collectErrorChain(e.cause, depth + 1, out);
  return out;
}

function statusOf(err: unknown): number | undefined {
  const e = err as { statusCode?: unknown; status?: unknown };
  for (const v of [e.statusCode, e.status]) if (typeof v === "number") return v;
  return undefined;
}

function messageOf(err: unknown): string {
  const m = (err as { message?: unknown }).message;
  return typeof m === "string" ? m : "";
}

function nameOf(err: unknown): string {
  const n = (err as { name?: unknown }).name;
  return typeof n === "string" ? n : "";
}

/** Maps any thrown value to one of the typed AI errors. */
export function classifyAiError(task: string, err: unknown): AiError {
  if (err instanceof AiError) return err;
  const chain = collectErrorChain(err);
  const message = `AI call failed for task "${task}": ${messageOf(err) || String(err)}`;
  if (chain.some((e) => nameOf(e) === "AbortError" || nameOf(e) === "TimeoutError")) {
    return new AiTimeoutError(task, message, err);
  }
  const statuses = chain.map(statusOf).filter((s): s is number => s !== undefined);
  const text = chain.map(messageOf).join(" ");
  if (statuses.includes(401)) return new AiConfigError(task, message, err);
  const spendLimit = statuses.includes(402) || (statuses.includes(403) && /budget|credit|quota|spend/i.test(text));
  if (spendLimit || statuses.includes(429) || /RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(text)) {
    return new AiQuotaError(task, message, err);
  }
  return new AiProviderError(task, message, err);
}

// ── Core call wrapper ───────────────────────────────────────────────────────

export interface AiCallOptions {
  driver?: AiDriver;
  env?: AiEnv;
  log?: AiLogger;
  /** Clock for latency (tests). */
  now?: () => number;
}

export interface AiTextResult {
  text: string;
  modelUsed: string;
  fallbackUsed: boolean;
  usage: { inputTokens: number | null; outputTokens: number | null };
}

export interface AiRerankResult {
  /** Indexes into the input `documents`, best first. */
  ranking: { index: number; score: number }[];
  modelUsed: string;
  fallbackUsed: boolean;
}

/**
 * The gateway may report a bare model name (`gemini-2.5-flash-lite`); map it
 * back to the chain's `provider/model` id. Unknown or missing → the primary.
 */
export function resolveModelUsed(profile: AiTaskProfile, reported: string | undefined): string {
  const chain = [profile.primary, ...profile.fallbacks];
  if (!reported) return profile.primary;
  if (chain.includes(reported)) return reported;
  const bare = reported.includes("/") ? reported.split("/").slice(1).join("/") : reported;
  return chain.find((m) => m.split("/").slice(1).join("/") === bare) ?? reported;
}

function assertOperation(task: AiTaskName, profile: AiTaskProfile, operation: AiOperation): void {
  if (!profile.operations.includes(operation)) throw new AiOperationNotAllowedError(task, operation);
}

async function withTimeout<T>(task: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AiTimeoutError(task, `Task "${task}" exceeded ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface CallSpec<R> {
  task: AiTaskName;
  operation: AiOperation;
  options: AiCallOptions;
  run: (driver: AiDriver, profile: AiTaskProfile, signal: AbortSignal) => Promise<R>;
  describe: (result: R) => { modelId?: string; inputTokens?: number; outputTokens?: number };
}

async function call<R>(spec: CallSpec<R>): Promise<{ result: R; profile: AiTaskProfile; modelUsed: string }> {
  const { task, operation, options } = spec;
  const env = options.env ?? process.env;
  const log = options.log ?? defaultAiLogger;
  const now = options.now ?? Date.now;

  const profile = resolveTaskProfile(task, env);
  assertOperation(task, profile, operation); // AC4: before any network call
  const driver = options.driver ?? getDefaultDriver(task, env);

  const started = now();
  try {
    const result = await withTimeout(task, profile.timeoutMs, (signal) => spec.run(driver, profile, signal));
    const info = spec.describe(result);
    const modelUsed = resolveModelUsed(profile, info.modelId);
    log({
      event: "ai_call",
      task,
      operation,
      requestedModel: profile.primary,
      modelUsed,
      fallbackUsed: modelUsed !== profile.primary,
      inputTokens: info.inputTokens ?? null,
      outputTokens: info.outputTokens ?? null,
      latencyMs: now() - started,
    });
    return { result, profile, modelUsed };
  } catch (err) {
    const typed = classifyAiError(task, err);
    log({
      event: "ai_call",
      task,
      operation,
      requestedModel: profile.primary,
      modelUsed: null,
      fallbackUsed: false,
      inputTokens: null,
      outputTokens: null,
      latencyMs: now() - started,
      errorType: typed.errorType,
    });
    throw typed;
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

export type AiTextInput = string | { system?: string; prompt?: string; messages?: ModelMessage[] };

function toMessages(input: AiTextInput): { system?: string; messages: ModelMessage[] } {
  if (typeof input === "string") return { messages: [{ role: "user", content: input }] };
  if (input.messages && input.messages.length > 0) return { system: input.system, messages: input.messages };
  return { system: input.system, messages: [{ role: "user", content: input.prompt ?? "" }] };
}

/** Text generation for a text task (AC2, AC3). */
export async function generateText(
  task: AiTaskName,
  input: AiTextInput,
  options: AiCallOptions = {}
): Promise<AiTextResult> {
  const { system, messages } = toMessages(input);
  const { result, profile, modelUsed } = await call({
    task,
    operation: "text",
    options,
    run: (driver, p, abortSignal) =>
      driver.text({
        primary: p.primary,
        fallbacks: p.fallbacks,
        system,
        messages,
        maxOutputTokens: p.maxOutputTokens,
        abortSignal,
      }),
    describe: (r) => ({ modelId: r.modelId, ...r.usage }),
  });
  return {
    text: result.text,
    modelUsed,
    fallbackUsed: modelUsed !== profile.primary,
    usage: { inputTokens: result.usage?.inputTokens ?? null, outputTokens: result.usage?.outputTokens ?? null },
  };
}

/** Image + prompt for a vision task (AC4 for non-vision tasks). */
export async function generateFromImage(
  task: AiTaskName,
  image: AiImageInput,
  prompt: string,
  options: AiCallOptions = {}
): Promise<AiTextResult> {
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: [
        { type: "image", image: image.data, mediaType: image.mediaType },
        { type: "text", text: prompt },
      ],
    },
  ];
  const { result, profile, modelUsed } = await call({
    task,
    operation: "vision",
    options,
    run: (driver, p, abortSignal) =>
      driver.text({
        primary: p.primary,
        fallbacks: p.fallbacks,
        messages,
        maxOutputTokens: p.maxOutputTokens,
        abortSignal,
      }),
    describe: (r) => ({ modelId: r.modelId, ...r.usage }),
  });
  return {
    text: result.text,
    modelUsed,
    fallbackUsed: modelUsed !== profile.primary,
    usage: { inputTokens: result.usage?.inputTokens ?? null, outputTokens: result.usage?.outputTokens ?? null },
  };
}

/** Reranks `documents` against `query` for a rerank task. */
export async function rerank(
  task: AiTaskName,
  query: string,
  documents: string[],
  options: AiCallOptions & { topN?: number } = {}
): Promise<AiRerankResult> {
  if (documents.length === 0) {
    const p = resolveTaskProfile(task, options.env ?? process.env);
    assertOperation(task, p, "rerank");
    return { ranking: [], modelUsed: p.primary, fallbackUsed: false };
  }
  const { result, profile, modelUsed } = await call({
    task,
    operation: "rerank",
    options,
    run: (driver, p, abortSignal) =>
      driver.rerank({
        primary: p.primary,
        fallbacks: p.fallbacks,
        query,
        documents,
        topN: options.topN,
        abortSignal,
      }),
    describe: (r) => ({ modelId: r.modelId }),
  });
  return { ranking: result.ranking, modelUsed, fallbackUsed: modelUsed !== profile.primary };
}

/**
 * The pinned embedding profile (gemini-embedding-001 @ 768, no fallbacks —
 * spec 087 §1a, spec 100 AC7–AC9). Throws `EmbeddingError` on any failure.
 */
export async function embed(texts: string[], { kind }: { kind: EmbeddingKind }): Promise<number[][]> {
  if (kind === "query") return Promise.all(texts.map((t) => embedQuery(t)));
  return embedDocuments(texts);
}
