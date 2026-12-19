# Feature: Model router — route all LLM calls through Vercel AI Gateway (100)

**GitHub Issue**: #238

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [x] Implementation started — **embeddings slice** (2026-12-16) and
  **router slice** (2026-12-19, see "Router slice" below). Enrichment
  migration (AC12, AC13, AC16 for `enrich.yml`) is not started
- [ ] Tests written
- [ ] Done

## Embeddings slice (implemented first, owner decision 2026-12-16)
The owner chose to move offer embeddings onto the gateway ahead of the rest of
this spec, **paid from gateway credits instead of BYOK**:
- `src/lib/ai/embeddingProfile.ts` gains `createGatewayEmbeddingTransport()`
  (AI SDK `embedMany` + `gateway.embeddingModel("google/gemini-embedding-001")`,
  `outputDimensionality: 768` and `taskType` for both the `google` and
  `vertex` endpoints, `maxRetries: 0`). It is the same pinned model and dims,
  so the vectors already stored stay valid. Nothing is re-embedded
- Transport is picked from configuration: the gateway when `AI_GATEWAY_API_KEY`
  or `VERCEL_OIDC_TOKEN` is set, otherwise direct Gemini (`GEMINI_API_KEY`,
  free tier). The choice is never a retry after a failed call
- Gateway errors: 401 → `config` (halt), 402 or a budget/credit 403 → `quota`
  with scope `day` (halt: the budget cap was reached), 429 → `quota`
  (wait and retry, spec 101), anything else → `provider`
- Cost, from live gateway prices on 2026-12-16: `google/gemini-embedding-001`
  costs $0.15 per 1M input tokens. At ~300 tokens per offer, a full re-embed of
  ~1,100 offers is ~$0.05, and ~100 new or changed offers a day is ~$0.14 per
  month. Cheaper models ($0.004–$0.025/M) would save cents but need a full
  re-embed, a new eval and a re-check of Sinhala/Tamil quality (087 §1), so
  the pinned model stays
- **Setup (owner):** create an AI Gateway API key, add it as the
  `AI_GATEWAY_API_KEY` secret in the GitHub `Production` environment, and set
  a team AI Gateway budget (for example $1/month) as the hard ceiling. Leave
  auto top-up off
- **Runtime detection on Vercel (fix, 2026-12-18):** on Vercel Functions the
  OIDC token is sent per request in the `x-vercel-oidc-token` header and is
  not in `process.env`, so `selectEmbeddingTransportKind()` also picks the
  gateway when `VERCEL=1`. Before this, production search found no
  credentials and silently ran keyword-only
- This slice satisfies AC7–AC9 and AC15 for embeddings. AC16 is done for
  `embed.yml`, `.env.example` and CLAUDE.md; `enrich.yml` gets the key when
  the LLM router lands
- `rag-answer` also uses credits (owner decision 2026-12-16): primary
  `google/gemini-2.5-flash-lite`, fallback `google/gemini-3.1-flash-lite`
  (prices and per-question estimate in spec 087 §5)
- Still open: whether `rerank` and the enrichment tasks (`enrich-summary`,
  `enrich-vision`) use credits or stay BYOK. The BYOK bullet below now covers
  only those

## Router slice (implemented 2026-12-19)
The LLM task router is built so spec 087 Stage 5 and spec 088 can call it.
Enrichment is **not** migrated yet: whether `enrich-summary` / `enrich-vision`
run on gateway credits or BYOK is still an open owner decision (see
"Embeddings slice"), and moving them would change who pays for every
enrichment call. Until that is decided, `crawler/enrichment/` keeps the
spec-057 providers unchanged.
- `src/lib/ai/tasks.ts` — Zod-validated task map (AC1). Capability rules
  checked at load: no duplicate models, rerank tasks use only `*/rerank*`
  models and allow nothing else, text tasks contain no rerank model, vision
  tasks contain no text-only model. `resolveTaskProfile()` drops Groq-backed
  models when `GROQ_API_KEY` is unset and promotes the next model if the
  primary was one (AC11)
- `src/lib/ai/client.ts` — `generateText`, `generateFromImage`, `rerank`,
  `embed` (pass-through to the pinned profile). One gateway request per call
  (`maxRetries: 0`); fallbacks go in `providerOptions.gateway.models`. The
  operation guard runs before credentials are checked or any request is made
  (AC4). Timeouts abort via `AbortSignal` and also race a timer, so a
  provider that ignores the signal still surfaces `AiTimeoutError` (AC5).
  Errors are classified by walking `lastError` / `errors` / `cause`: 401 →
  `AiConfigError`, 429 / 402 / budget 403 / quota text → `AiQuotaError`,
  abort → `AiTimeoutError`, anything else → `AiProviderError` (AC6). One
  `console.info` JSON line per call (AC10). `modelUsed` comes from the
  gateway's `response.modelId`, mapped back to the chain's `provider/model`
  id; `fallbackUsed` is `modelUsed !== primary`
- `src/lib/ai/errors.ts` — typed errors, each with `errorType`
- `src/lib/ai/noNextImports.test.ts` — static scan: no `next/*` and no `@/`
  alias imports under `src/lib/ai/` (AC14)
- Model choices (gateway catalog checked 2026-12-19, `@ai-sdk/gateway`
  4.0.170 / `ai` 7.1.8):

| Task | Primary | Fallbacks | timeoutMs | maxOutputTokens |
|------|---------|-----------|-----------|-----------------|
| `enrich-summary` | `google/gemini-2.5-flash-lite` | `google/gemini-3.1-flash-lite`, `meta/llama-3.3-70b` (Groq-backed, only with `GROQ_API_KEY`) | 30 000 | 1024 |
| `enrich-vision` | `google/gemini-2.5-flash` | `google/gemini-2.5-flash-lite` | 60 000 | 2048 |
| `rag-answer` | `google/gemini-2.5-flash-lite` | `google/gemini-3.1-flash-lite` | 15 000 | 600 |
| `rerank` | `cohere/rerank-v3.5` | — | 5 000 | 1 (unused) |

  `rerank` has no fallback because gateway fallback lists for reranking
  models are not documented; Stage 5 should treat an `AiError` from rerank as
  "keep the fused order". The enrichment model ids are provisional until the
  migration decides credits vs BYOK

## Purpose
Enrichment (`semanticSummary`, image condition extraction), spec 087 Stage 5
(RAG answers + reranking) and the agent search (#190, spec 088) all need LLM
calls with fallbacks. Today the only fallback logic is the hand-rolled
Gemini → Groq registry/router from spec 057
(`crawler/enrichment/providers/`), which every new caller would have to copy.
This spec adds one shared AI module that sends every LLM call through
**Vercel AI Gateway** (via the AI SDK), with routing set per task in one config
file, plus a separate **pinned** embedding profile that can never fall back to
a different model or dimension.

## Scope

### In Scope
- A shared module at `src/lib/ai/`, importable from both `src/` (Vercel
  serverless) and `crawler/` (GitHub Actions, run with `tsx`). It must not
  import anything Next.js-specific so the crawler can use it.
- **Task routing config** — one file, `src/lib/ai/tasks.ts`, holding a typed
  (Zod-validated at module load) map of task → profile:
  - `primary` model id (gateway `provider/model` form)
  - `fallbacks`: ordered list of model ids (passed as
    `providerOptions.gateway.models`)
  - `timeoutMs`
  - `maxOutputTokens`
  - `operations`: the operations the task may perform
    (`"text" | "vision" | "rerank"`)
  - Initial tasks:
    - `enrich-summary` — cheap/fast text model; replaces the spec-057
      Gemini → Groq spillover for semantic summaries and date-condition text
    - `enrich-vision` — image condition extraction
      (`extractConditionsFromImages.ts`); vision-capable models only (needed
      so the migration keeps today's behaviour — Groq stays excluded from
      vision, as in spec 057)
    - `rag-answer` — spec 087 Stage 5 answers: `google/gemini-2.5-flash-lite`
      → `google/gemini-3.1-flash-lite`, on gateway credits (decided
      2026-12-16)
    - `rerank` — spec 087 Stage 5 reranking (a reranking model available on
      the gateway)
  - `agent` (#190) is added later by spec 088; the config shape must allow
    adding a task with one new entry and no other code change.
- **Public API** of the module (names indicative, final names chosen at
  implementation):
  - `generateText(task, prompt | messages)`
  - `generateFromImage(task, image, prompt)` — only allowed for tasks whose
    `operations` include `"vision"`
  - `rerank(task, query, documents)` — only for tasks with `"rerank"`
  - `embed(texts, { kind: "query" | "document" })` — the pinned embedding
    profile (see below)
  - Calling an operation a task does not allow throws a typed
    `AiOperationNotAllowedError` before any network call.
- **Pinned embedding profile** (rule from spec 087 §1a — must not break):
  - Exactly one profile: model `google/gemini-embedding-001`, 768
    dimensions, defined as a constant in `src/lib/ai/embeddingProfile.ts`.
  - It may use the gateway as transport (for the key and the logs) but is sent
    with **no** `models` fallback list and no `order` that could pick another
    model.
  - Every returned vector is checked: length must be 768, else a typed
    `EmbeddingProfileMismatchError` is thrown and the vector is discarded.
  - On any embedding failure the call throws; callers degrade (keyword-only
    search). The module never retries on another model.
  - Spec 087's shared embedding module switches its transport to this profile;
    model id and dimension stay the same, so stored vectors stay valid.
- **Billing per task** (amended 2026-12-16): embeddings and `rag-answer` are
  paid from **gateway credits**. `rerank` and the enrichment tasks are still
  open (see "Embeddings slice"); the original plan for them was **BYOK**, where
  the gateway uses the project's existing `GEMINI_API_KEY` / `GROQ_API_KEY` so
  their free tiers are consumed. Gateway pricing and limits are re-verified at
  implementation time and recorded in this spec's Notes.
- **Spend is capped by the budget** (replaces "no paid overage"): the AI
  Gateway team budget is the hard ceiling, and credit top-up / auto-recharge
  stays off (a setup requirement). When a public-site request (`/api/ask`,
  later `/api/agent`) hits quota or the budget cap on every model in its
  chain, the module throws `AiQuotaError` and the route returns a 503 with a
  fallback. It never retries in a way that spends past the cap.
- **Auth**:
  - Crawler / enrichment workflows: `AI_GATEWAY_API_KEY` GitHub Actions secret,
    added to `.github/workflows/enrich.yml` (and any other workflow that calls
    the module).
  - Vercel: the deployment's OIDC token (`VERCEL_OIDC_TOKEN`, picked up
    automatically by the AI SDK gateway provider) or the same
    `AI_GATEWAY_API_KEY`.
  - Locally: `AI_GATEWAY_API_KEY` in `.env.local`.
- **Migration** of `crawler/enrichment/`:
  - `semanticSummary.ts` → `generateText("enrich-summary", …)`
  - `extractConditionsFromImages.ts` → `generateFromImage("enrich-vision", …)`
  - `providers/` (registry, router, gemini/groq providers) and
    `geminiClient.ts` are removed once nothing imports them, along with their
    tests, which are replaced by `src/lib/ai/` tests covering the same
    behaviours.
  - No change in behaviour: the existing `enrichOffer.test.ts`, `run.test.ts`,
    `semanticSummary.test.ts`, `extractConditionsFromImages.test.ts` still
    pass (with their mocks pointed at the new module). `run.ts`'s circuit
    breaker still counts only genuine per-offer failures — a call that
    succeeds on a fallback model is not a failure.
  - Spec-057 behaviour holds: `GROQ_API_KEY` stays optional; with it absent,
    Groq models are dropped from every task's fallback chain at load time and
    the task runs Gemini-only.
- **Observability**: every call emits one structured log line
  (`console.info` JSON) with: `task`, `requestedModel`, `modelUsed`,
  `fallbackUsed` (boolean), `inputTokens`, `outputTokens`, `latencyMs`, and on
  failure `errorType`. Errors are typed: `AiQuotaError`, `AiTimeoutError`,
  `AiProviderError` (plus the two profile/operation errors above). Prompts,
  offer text and keys are never logged.
- **Timeouts**: each call is aborted after the task's `timeoutMs` (via
  `AbortSignal`) and surfaces `AiTimeoutError`.

### Out of Scope
- Building spec 087 Stage 5 itself (`/api/ask`, Ask box) or #190 / spec 088 —
  this spec only provides the layer they call.
- LiteLLM, OpenRouter or any self-hosted proxy.
- Changing the embedding model or dimension, or re-embedding stored offers.
- Changing enrichment prompts or output formats.

## Data Contract
References: `specs/data/offer.schema.ts` — `OfferSchema` (read-only here;
enrichment fields such as `semanticSummary` keep their existing shape). No
schema change.

New internal (non-persisted) Zod schemas, defined in `src/lib/ai/tasks.ts`:
- `AiTaskProfileSchema` — `{ primary, fallbacks, timeoutMs, maxOutputTokens, operations }`
- `AiTaskConfigSchema` — record of task name → `AiTaskProfileSchema`

## API Contract
No public endpoint added or changed. `specs/api/openapi.yaml` is untouched.
The module is a library used by future routes (`/api/ask`, spec 087 Stage 5;
agent search, spec 088), which define their own contracts.

## UI Behaviour
None — no user-facing change. Enrichment output on the site is unchanged.

## Acceptance Criteria
- [x] AC1 _(router slice)_: `src/lib/ai/tasks.ts` defines `enrich-summary`, `enrich-vision`,
  `rag-answer` and `rerank`, each with primary model, ordered fallbacks,
  `timeoutMs`, `maxOutputTokens` and `operations`; the config is validated by
  Zod at load and an invalid entry throws at startup.
- [x] AC2 _(router slice)_: `generateText(task, …)` sends the task's primary model and its
  fallbacks, in order, as the gateway `models` list; the resolved
  `modelUsed` is returned/logged.
- [x] AC3 _(router slice)_: When the primary model fails and a fallback answers, the call
  succeeds and the log line has `fallbackUsed: true` and `modelUsed` set to
  the fallback.
- [x] AC4 _(router slice)_: Calling an operation not listed in a task's `operations` (e.g.
  `generateFromImage("rag-answer", …)`) throws `AiOperationNotAllowedError`
  without any network call.
- [x] AC5 _(router slice)_: A call exceeding the task's `timeoutMs` is aborted and throws
  `AiTimeoutError`.
- [x] AC6 _(router slice)_: Quota (429 / gateway quota) on every model in the chain throws
  `AiQuotaError`; provider 5xx/other failures throw `AiProviderError`.
- [x] AC7 _(embeddings slice)_: `embed()` always requests `google/gemini-embedding-001` with 768
  dimensions and never sends a `models` fallback list or `order`.
- [x] AC8 _(embeddings slice)_: When the embedding call fails, `embed()` throws and makes no second
  call to any other model.
- [x] AC9 _(embeddings slice)_: A returned vector whose length is not 768 raises
  `EmbeddingProfileMismatchError` _(implemented as
  `EmbeddingError("invalid_response")`, the existing 087 error type)_.
- [x] AC10 _(router slice)_: Every call logs one JSON line with `task`, `requestedModel`,
  `modelUsed`, `fallbackUsed`, `inputTokens`, `outputTokens`, `latencyMs`
  (and `errorType` on failure), and no prompt text or keys.
- [x] AC11 _(router slice: chain gating done; "enrichment runs Gemini-only" is verified when enrichment migrates)_: With `GROQ_API_KEY` unset, no task's chain contains a Groq model
  and enrichment runs Gemini-only; with it set, Groq models appear where
  configured (text tasks only, never `enrich-vision`).
- [ ] AC12: `semanticSummary.ts` and `extractConditionsFromImages.ts` call the
  shared module; `crawler/enrichment/providers/` and `geminiClient.ts` are
  removed (no remaining imports), and the existing enrichment tests pass.
- [ ] AC13: `run.ts` circuit breaker does not count a call that succeeded on a
  fallback model as a failure.
- [x] AC14 _(router slice)_: The module works from the crawler runtime: `src/lib/ai/` imports no
  `next/*` module (enforced by a test).
- [x] AC15 _(embeddings slice)_: Gateway auth reads `AI_GATEWAY_API_KEY` when set, otherwise relies
  on the Vercel OIDC token; when neither is present the module throws a clear
  configuration error at first call (not at import).
- [ ] AC16: `AI_GATEWAY_API_KEY` is added to `.env.example`, to `enrich.yml`'s
  env, and to CLAUDE.md "Environment Variables"; CLAUDE.md's architecture tree
  lists `src/lib/ai/`.

## Test Cases

| Test | Type | AC |
|------|------|----|
| task config parses; each initial task has all fields | unit (`src/lib/ai/tasks.test.ts`) | AC1 |
| invalid task entry (missing primary / bad timeout) fails Zod validation | unit | AC1 |
| generateText passes primary + ordered fallbacks as gateway `models` (mocked gateway) | unit (`src/lib/ai/client.test.ts`) | AC2 |
| primary fails, fallback succeeds → result returned, log has fallbackUsed true | unit | AC3 |
| disallowed operation throws AiOperationNotAllowedError, gateway mock not called | unit | AC4 |
| slow mock exceeding timeoutMs → AiTimeoutError | unit (fake timers) | AC5 |
| all models 429 → AiQuotaError; 500 → AiProviderError | unit | AC6 |
| embed request uses gemini-embedding-001, 768 dims, no models/order options | unit (`src/lib/ai/embeddingProfile.test.ts`) | AC7 |
| embed failure throws, mock called exactly once, no other model requested | unit | AC8 |
| embed returns 512-length vector → EmbeddingProfileMismatchError | unit | AC9 |
| log line shape asserted; prompt text and key absent from output | unit | AC10 |
| GROQ_API_KEY unset → no groq/* model in any chain; set → present in text tasks, absent from enrich-vision | unit | AC11 |
| semanticSummary / extractConditionsFromImages call shared module (mocked) | unit (existing test files, mocks updated) | AC12 |
| existing enrichOffer / run / semanticSummary / extractConditionsFromImages tests pass | unit | AC12 |
| run.ts: fallback success does not increment consecutiveFailures | unit (`crawler/enrichment/run.test.ts`) | AC13 |
| no file under src/lib/ai imports `next/` | unit (static import scan) | AC14 |
| no AI_GATEWAY_API_KEY and no OIDC token → config error on first call, import succeeds | unit | AC15 |
| enrichment run against real gateway with BYOK keys writes a semanticSummary | integration (mock-based approximation; `// TODO: integration test needs real gateway + DB`) | AC2, AC12 |
| docs/env updates present (`.env.example`, enrich.yml, CLAUDE.md) | manual review in PR | AC16 |

No e2e rows: there is no user-facing change.

## Edge Cases
- Gateway itself unreachable: surfaces as `AiProviderError`; enrichment leaves
  the offer `pending` for the next run, as today.
- BYOK key revoked/invalid for one provider: that provider's models fail and
  the chain falls through to the next; if none remain, `AiProviderError`.
- Fallback chain would include a model lacking a needed capability (e.g. a
  text-only model in `enrich-vision`): rejected by config validation (AC1).
- Gateway response missing usage data: tokens logged as `null`, call still
  succeeds.
- Embedding model temporarily unavailable: search degrades to keyword-only
  (spec 087); never a different embedding model.
- Gateway credits exhausted or the team budget cap reached (402, or a 403 that
  mentions budget or credits) with auto-recharge off: treated as
  `AiQuotaError` → 503 on public routes, `pending` in enrichment, and the
  embedding job halts for the run (spec 101 AC11).

## Documentation Impact
- CLAUDE.md "Environment Variables": add `AI_GATEWAY_API_KEY` (crawler secret;
  on Vercel OIDC or the same key); note `GEMINI_API_KEY` / `GROQ_API_KEY` are
  now used via gateway BYOK.
- CLAUDE.md "Architecture": add `/src/lib/ai/` (model router + pinned embedding
  profile — spec 100); update the `/crawler/enrichment/` line to drop the
  direct Gemini/Groq mention.
- `.env.example`: add `AI_GATEWAY_API_KEY`.
- README.md: update any enrichment/LLM-provider description that names the
  spec-057 registry.
- Spec 057: add a note that its provider layer is superseded by spec 100.
- Spec 087: mark the "Stage 5 blocked on #238" dependency as unblocked once
  merged.

## Notes
- Related: spec 057 (superseded provider router), spec 087 §1a and Stage 5
  (pinned embedding profile, `rag-answer`, `rerank`), spec 088 / #190 (agent,
  future `agent` task).
- **Blocks** spec 087 Stage 5 and #190. Spec 087 Stages 1–4 do not wait for
  this.
- Decision made while drafting (not in the issue text): an `enrich-vision`
  task is added so the migration covers `extractConditionsFromImages.ts`
  without changing behaviour; the issue's initial task list named only
  `enrich-summary`, `rag-answer`, `rerank`.
- Exact model ids for each task (beyond the pinned embedding model) are chosen
  at implementation time from what the gateway lists and BYOK supports, and
  recorded here.
- Package: AI SDK (`ai`) with its gateway provider; versions pinned at
  implementation.
