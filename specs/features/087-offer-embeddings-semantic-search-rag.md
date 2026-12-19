# Feature: Offer Embeddings, Semantic Similarity, Hybrid Search and RAG Q&A (087)

**GitHub Issue**: #188

## Status
- [x] Spec drafted
- [x] Spec reviewed (issue labelled `approved`)
- [x] Implementation started — Stage 0 (research decision, eval set, eval script, RRF helper)
- [x] Stage 1 — embedding profile module, embeddings + version metadata in enrichment, backfill script
- [x] Stage 2 — Atlas Vector Search index definition + migration, `$vectorSearch` helper
- [x] Stage 3 — semantic `/api/offers/{id}/similar` with category fallback
- [x] Stage 4 — hybrid `/api/offers?q=` (RRF), query-embedding cache, MRR@10 + eval CI gate
- [ ] Tests written
- [ ] Done

## Purpose
Offers are only findable by keyword (Atlas `$search`, spec 013) and "similar
offers" is category + overlapping-validity matching only (spec 046). Spec 044
added `semanticSummary` and reserved `embedding?: number[]` on the offer schema
but deferred populating it. This spec turns offers into vector embeddings so the
site can (1) show semantically similar offers across banks, (2) match
meaning-based queries ("cheap seafood dinner this weekend"), and (3) answer
natural-language questions grounded **only** in retrieved, non-expired offers.
It is staged: a research decision first, then five independently shippable
implementation stages. Each stage can be its own PR against this spec.

## Scope

### In Scope
- **Stage 0 — Research decision** (written into the "Architecture Decision"
  section of this spec, in the first PR, before any code). Must record:
  - Embedding model + dimension, chosen from: a current Gemini embedding model
    (reuse `GEMINI_API_KEY`; verify the live model name, dimensions and
    free-tier RPM/RPD at implementation time), and at least one open-source
    sentence-transformer runnable in GitHub Actions. Criteria: quality on short
    offer text, multilingual (Sinhala/Tamil) handling, free-tier fit for
    ~700 offers/day + re-embeds
  - Embedding input text: `semanticSummary` vs. a composed
    `title + merchant + description + discountLabel + category + bankDisplayName`
    string (one vector per offer)
  - Atlas Vector Search fit on the current M0 cluster (index count and size
    limits for ~1k vectors at the chosen dimension), with a fallback only if
    it doesn't fit
  - Hybrid strategy: reciprocal-rank fusion (RRF, k = 60 unless the eval says
    otherwise) of `$search` and `$vectorSearch` vs. pure vector
  - RAG answering LLM via the spec-057 provider router (Gemini → Groq),
    prompt design, latency and per-query cost
  - Results of the evaluation below (keyword vs. vector vs. hybrid)
- **Evaluation set** `crawler/enrichment/eval/semanticQueries.json`: ≥ 20
  labelled queries → expected offer matches (by merchant + bank, so they
  survive re-scrapes), plus a script that reports recall@5 per strategy
- **Stage 1 — Populate embeddings** in `crawler/enrichment/` for offers that
  are new or whose embedding input text changed (track via a stored hash of
  the input text), plus a one-off backfill via `/run-migration`. Runs in the
  enrichment workflow only; never blocks or fails the crawl (same decoupling
  as spec 044). All embedding calls (offer and query) go through one shared
  **embedding profile** module (Architecture Decision §1a); vectors are stored
  with full version metadata (Data Contract) and are never returned by any API
  (§3)
- **Stage 2 — Atlas Vector Search index** definition checked into the repo
  and a `$vectorSearch` query helper in `src/lib/` that goes through the
  Mongoose `Offer` model's `aggregate()` (no raw driver calls), always
  pre-filtering to non-expired offers
- **Stage 3 — Semantic similar offers**: `GET /api/offers/{id}/similar`
  returns nearest neighbours by embedding, excluding the source offer and
  expired offers; falls back to today's category matching when the source
  offer has no embedding or the vector query fails
- **Stage 4 — Hybrid search** behind `GET /api/offers?q=`: RRF of keyword and
  vector results when an embedding for the query can be computed; keyword-only
  otherwise. Response shape unchanged
- **Stage 5 — RAG Q&A**: new `POST /api/ask` (body `{ question: string }`,
  Zod-validated, 3–300 chars) that retrieves top-k (k = 8) offers via the
  hybrid helper (reranked, §4), asks the LLM, through the model router
  (#238, task `rag-answer`), to answer **only** from those offers, and returns
  `{ answer: string, citations: { offerId: string, title: string, url: string }[] }`.
  Rate-limited per IP through the existing Upstash limiter in
  `src/middleware.ts`. UI: an "Ask about offers" box on the home page that
  renders the answer and cited offers as links to `/offers/{id}`

### Out of Scope
- A multi-step agent with tool calling (that is #190 / spec 088)
- Any new paid service, separate vector database, or self-hosted model server
- Personalisation, user accounts, or storing user questions beyond request logs
- Changing the keyword Atlas Search index definition from spec 013

## Data Contract
References: `specs/data/offer.schema.ts` — `OfferSchema.semanticSummary`,
`OfferSchema.embedding` (already defined, currently unpopulated). Stage 1 adds
the following version metadata, as a schema change made in
`specs/data/offer.schema.ts` by the implementing PR (with the Mongoose model
derived from it), not by this spec:

| Field | Type | Purpose |
|---|---|---|
| `embedding` | `number[]` | The vector (768 numbers). Excluded from every API response (AC14) |
| `embeddingModel` | `string` | Profile id, e.g. `google/gemini-embedding-001` |
| `embeddingDims` | `number` | e.g. `768` — must equal the index's `numDimensions` |
| `embeddingInputVersion` | `number` | Version of `buildEmbeddingInput()`; bump when the composed text format changes |
| `embeddingInputHash` | `string` | SHA-256 of the composed input text |
| `embeddedAt` | `Date` | When the vector was written |

A vector is **stale** when any of `embeddingModel`, `embeddingDims`,
`embeddingInputVersion` or `embeddingInputHash` differs from the current
profile/input; stale offers are re-embedded on the next run (AC3, AC17).
For a model or dimension change, see §3 "Re-embedding without downtime".

## API Contract
- `GET /api/offers/{id}/similar` — same response shape as today (spec 046)
- `GET /api/offers?q=` — same response shape as today
- **New** `POST /api/ask` — request/response as above; errors: 400 (invalid
  body), 429 (rate limited), 503 (`{ error: "ask_unavailable" }` when the LLM
  or vector search is unavailable)

`specs/api/openapi.yaml` must be updated by the implementing PR to add
`/ask` (this spec does not edit it).

## UI Behaviour
- Offer detail page "Similar offers" section shows semantically related offers
  from any bank/category (Stage 3); visually unchanged
- Search results for meaning-based queries include relevant offers whose text
  does not contain the query words (Stage 4)
- Home page "Ask about offers" box (`data-testid="ask-box"`): user types a
  question, sees a loading state, then an answer (`data-testid="ask-answer"`)
  with a list of cited offers (`data-testid="ask-citation-{offerId}"`) linking
  to their detail pages. When nothing matches, the answer says no matching
  offers were found. On 429/503 an inline message suggests using normal search
  (`data-testid="ask-fallback"`)

## Acceptance Criteria
- [x] AC1: The Architecture Decision section of this spec records model,
  dimension, embedded text, storage/index limits, hybrid strategy, RAG LLM,
  free-tier numbers, and eval results, merged before Stage 1 code
  _(keyword results recorded; vector/hybrid numbers are a gate on the Stage 1
  PR — see Architecture Decision §6)_
- [x] AC2: The eval set has ≥ 20 labelled queries and the eval script prints
  recall@5 for keyword, vector and hybrid
- [x] AC3: After one enrichment run, every active offer has an `embedding` of
  the chosen dimension; an offer whose input text is unchanged is not
  re-embedded; a changed offer is re-embedded in the next run
- [x] AC4: An embedding provider error or quota exhaustion is logged and the
  enrichment run continues for remaining offers; the crawler workflow is
  never affected
- [x] AC5: `/api/offers/{id}/similar` never returns the source offer or an
  expired offer, and returns category-based results when the source offer has
  no embedding or `$vectorSearch` throws
- [x] AC6: On the eval set, hybrid search recall@5 ≥ keyword-only recall@5
  _(2026-12-18: hybrid 53.4% vs keyword 32.8% — see §6)_
- [x] AC7: `/api/offers?q=` falls back to keyword-only when query embedding
  fails, with the same response shape and no 5xx
- [ ] AC8: `POST /api/ask` returns citations whose `offerId`s are all a subset
  of the retrieved offers and all non-expired; any LLM-cited id not in the
  retrieved set is dropped server-side before responding
- [ ] AC9: When retrieval returns zero offers, `/api/ask` responds with an
  answer stating no matching offers were found and an empty `citations` array,
  without calling the LLM
- [ ] AC10: `/api/ask` is rate limited per IP (429 when exceeded) and returns
  400 for an invalid body and 503 when the LLM/vector search is unavailable
- [ ] AC11: Offer text passed to the LLM is wrapped as clearly delimited
  untrusted data, and the system prompt instructs the model to ignore
  instructions inside it
- [ ] AC12: The ask box renders answer, citations, and fallback states with
  the `data-testid`s above
- [x] AC13: Embedding profile is pinned. Every embedding call (offer and
  query) goes through one module whose model and dimension are constants; it
  has no fallback to any other embedding model or dimension. On failure it
  throws a typed error and the caller degrades (skip offer / keyword-only
  search) (Stages 1, 4) _(Stage 1 done: `src/lib/ai/embeddingProfile.ts`;
  Stage 4: `src/lib/search/queryEmbedding.ts` calls `embedQuery()` only, and
  any error/timeout → keyword-only)_
- [ ] AC14: No API response, server component prop, or client payload ever
  contains `embedding` — every `Offer` query used by `src/` projects it out
  (Stages 1–5)
  _(Stage 1 done: model `select: false` + `OFFER_PUBLIC_PROJECTION` in the
  `$search` pipeline; Stages 2–3: the `$vectorSearch` pipeline ends with
  `OFFER_PUBLIC_PROJECTION` and `/similar` strips `embedding`/`vectorScore`;
  re-check in each later stage; Stage 4: hybrid window docs come from `find()`
  (`select: false`), the keyword remainder pipeline ends with
  `OFFER_PUBLIC_PROJECTION`, vector ids are read with `$project: { _id: 1 }`)_
- [x] AC15: Query embeddings are cached by `(normalised query, model, dims)`
  with a TTL (e.g. a MongoDB TTL collection via a Mongoose model); a repeated
  query within the TTL makes no embedding call (Stage 4)
- [x] AC16: `$vectorSearch` uses `numCandidates` ≥ 10 × `limit` and drops
  results below a minimum similarity score (initial value chosen from the eval
  set and recorded in §4); a query with no result above it returns keyword
  results only (Stages 3–4)
  _(Stages 2–3 done: `numCandidates` = 10 × limit; `/similar` tops up with
  category matches when too few clear the min score. Stage 4: no vector hit
  above the min score → `runHybridSearch()` returns `null` and
  `/api/offers?q=` serves keyword-only results. `MIN_VECTOR_SCORE` tuned to
  0.78 on the eval set on 2026-12-18 — see §4)_
- [x] AC17: Each stored vector carries `embeddingModel`, `embeddingDims`,
  `embeddingInputVersion`, `embeddingInputHash` and `embeddedAt`; a change to
  any of the first four marks the offer stale (Stage 1)
- [ ] AC18: The eval script also reports MRR@10, and CI fails the Stage 4 PR
  (and later PRs touching `src/lib/search/`) if hybrid recall@5 drops more than
  5 points below the recorded baseline (Stages 4–5)
  _(Stage 4: MRR@10 in the report; `checkBaseline()` + `search-eval.yml` on PRs
  touching `src/lib/search/`, `src/lib/ai/` or the eval. **The gate is skipped
  until `baseline.json` has a hybrid number**, recorded from a run with
  `GEMINI_API_KEY` — see §6)_
- [ ] AC19: Stage 5 LLM calls (`rag-answer`, `rerank`) go through the model
  router from #238; no direct provider SDK call in `src/app/api/ask/` (Stage 5)

## Test Cases

| Test | Type | AC |
|------|------|----|
| eval script computes recall@5 for three strategies on a fixture corpus | unit (`eval.test.ts`) | AC2 |
| embedding job embeds new offers, skips unchanged hash, re-embeds changed | unit (`crawler/enrichment/embedOffers.test.ts`, mocked provider) | AC3 |
| provider throws/429 mid-batch → logged, remaining offers processed | unit | AC4 |
| vector helper always adds non-expired pre-filter | unit (`src/lib/.../vectorSearch.test.ts`) | AC5 |
| `/similar` excludes source + expired; falls back on missing embedding; falls back on `$vectorSearch` throw | unit (`similar/route.test.ts`) | AC5 |
| RRF merges two ranked lists deterministically | unit (`hybrid.test.ts`) | AC6 |
| `/api/offers?q=` keyword fallback on embed failure, same shape | unit (`route.test.ts`) | AC7 |
| `/api/ask` drops hallucinated citation ids; only non-expired | unit (`ask/route.test.ts`) | AC8 |
| `/api/ask` zero retrieval → no LLM call, empty citations | unit | AC9 |
| `/api/ask` 400 invalid body, 429 rate limited, 503 LLM down | unit | AC10 |
| prompt builder wraps offer text in delimiters + includes ignore-instructions line | unit (`buildAskPrompt.test.ts`) | AC11 |
| AskBox renders loading, answer + citations, fallback | component (`AskBox.test.tsx`) | AC12 |
| home page ask flow with `/api/ask` mocked → answer + citation link navigates to offer | e2e (`e2e/ask-offers.spec.ts`, resilient SSR pattern) | AC12 |
| embedding module: fixed model/dims, no fallback model on error, typed error thrown | unit (`embeddingProfile.test.ts`) | AC13 |
| every `src/` Offer query excludes `embedding` (helper + route responses) | unit | AC14 |
| query-embedding cache hit skips the embed call; miss/expiry calls it | unit (mocked model) | AC15 |
| vector helper sets `numCandidates` ≥ 10×limit and filters below min score | unit | AC16 |
| stale detection on model / dims / inputVersion / hash change | unit | AC17 |
| eval script reports MRR@10; CI gate compares against baseline | unit (`eval.test.ts`) | AC18 |
| `/api/ask` calls the router (`rag-answer`, `rerank`), not a provider SDK | unit (mocked router) | AC19 |
| hybrid ≥ keyword recall@5 on live Atlas eval | integration | AC6 — `// TODO: integration test needs real DB` |
| backfill populates all active offers | integration | AC3 — `// TODO: integration test needs real DB` |

## Edge Cases
- Embedding dimension change (model swap) → blue/green re-embed into a second
  field and index, switch reads after the eval passes (§3); never mix vectors
  from two models in one index
- Embedding provider down while the router has healthy chat models → search
  goes keyword-only; it must **not** embed the query with a different model
  (AC13)
- A query vector and offer vectors from different profiles (e.g. mid-migration)
  → the search helper reads only the field/index matching the current query
  profile
- Query embedding latency > 1.5 s → treat as failure and use keyword-only
- Sinhala/Tamil queries → evaluated in the eval set (at least 2 queries)
- Prompt-injection text inside a scraped offer → cannot change the answer
  format or cause citations outside the retrieved set (AC8 enforces this
  server-side regardless of model behaviour)
- Quota exhaustion or the AI Gateway team budget cap reached on a public
  site → 503 + fallback UI. Spend never goes past the budget cap (credits
  rule, amended 2026-12-16, see §5)

## Architecture Decision
_Stage 0 (AC1). Recorded 2026-12-14. External limits below were checked
against vendor docs/forums on that date and must be re-verified when the
stage that depends on them is implemented._

### 1. Embedding model — `gemini-embedding-001`, 768 dimensions
| Option | Dims | Multilingual (si/ta) | Free tier | Query-time on Vercel |
|---|---|---|---|---|
| **`gemini-embedding-001`** (Gemini API, GA) | 3072 default; Matryoshka truncation to 1536/768 recommended | Yes (100+ languages incl. Sinhala, Tamil) | ~100 RPM, ~30k TPM, ~1k RPD (Google staff forum answer; no official table found) | Yes — one HTTPS call, reuses `GEMINI_API_KEY` |
| `multilingual-e5-small` via transformers.js (open source) | 384 | Yes | Free (runs in GitHub Actions) | **No** — ~120 MB ONNX model + WASM runtime in a serverless function: cold starts and bundle size make it unfit for per-query embedding |
| `all-MiniLM-L6-v2` (open source) | 384 | **No** (English-only) | Free | Same problem as above |

**Decision:** `gemini-embedding-001` with `outputDimensionality: 768`,
`taskType: RETRIEVAL_DOCUMENT` for offers and `RETRIEVAL_QUERY` for user
queries. Reasons: queries must be embedded at request time on Vercel (rules out
local models), it reuses the existing key (no new env var, no new paid
service), and it handles Sinhala/Tamil. 768 keeps storage small while staying in
Google's recommended quality band. Because truncated vectors are not
unit-normalised, the index uses `cosine` similarity.

Free-tier fit: steady state is the day's new/changed offers (tens to low
hundreds) — well inside 1k RPD. The one-off backfill of ~1,200 offers uses
batch requests of 100 texts (≈12 requests; an offer's input averages ~150–300
tokens, so ~30k TPM paces it at roughly 100–200 offers/min → under 15 min). On
429 the run stops embedding and leaves the rest for the next run (AC4). The
constants live in `crawler/enrichment/eval/runEval.ts` (`EMBEDDING_MODEL`,
`EMBEDDING_DIMENSIONS`) and Stage 1 moves them to a shared module.

### 1a. Embedding profile and the model router (amended 2026-12-14)
LLM calls will go through **Vercel AI Gateway** (#238 — the model router).
Embeddings are treated differently from chat/answer calls:

- **One pinned embedding profile**, in a shared module usable from both
  `crawler/` and `src/` (e.g. `src/lib/ai/embeddingProfile.ts`): model
  `google/gemini-embedding-001` (available on AI Gateway as an embedding
  model), 768 dims, task type `RETRIEVAL_DOCUMENT` for offers and
  `RETRIEVAL_QUERY` for queries. Exports `embedDocuments()`, `embedQuery()` and
  the profile id/dims constants used for stale detection.
- **No fallback for embeddings, ever.** Query and offer vectors are only
  comparable when the same model and dimension made them. A router-style
  fallback to another embedding model would silently return meaningless
  results. On failure the profile throws a typed error; Stage 1 skips the
  offer, Stage 4 goes keyword-only (AC13).
- **Transport:** Stages 1–4 do **not** wait for #238. They call the provider
  through this module (today `@google/genai`, as in `runEval.ts`). When #238
  lands, only the module's transport switches to the gateway (same model id,
  same dims, no `models` fallback list), so stored vectors stay valid.
- **Chat/answer calls are routed** by task through #238 with fallbacks:
  `rag-answer` and `rerank` (Stage 5), later `agent` (#190).
  **Stage 5 depends on #238.** _(Unblocked 2026-12-19: the spec 100 router
  slice provides `generateText("rag-answer", …)` and `rerank("rerank", …)` in
  `src/lib/ai/client.ts`.)_
- **Cost (amended 2026-12-16, owner decision):** embeddings and `rag-answer`
  go through the gateway **paid from gateway credits (no BYOK)**, bounded by
  the AI Gateway team budget cap with auto top-up off. Reaching the cap is
  treated like quota exhaustion: 503 on public routes, never more spend (Edge
  Cases). The other routed tasks (`rerank`, enrichment) are decided in spec
  100. Embedding the offer and the query with the same model is what makes
  retrieval work; the answering model only receives offer text, so it is
  independent of the embedding model and can change without re-embedding.

### 2. Embedding input — composed fields, not `semanticSummary`
`buildEmbeddingInput()` in `crawler/enrichment/eval/eval.ts`:
`title`, `Merchant:`, `Category:`, `Discount:` (discountLabel), `Bank:`
(bankDisplayName), then the first 1,000 chars of `description`. One vector per
offer. `semanticSummary` is LLM-generated, only present on enriched offers and
non-deterministic, so it would make the change hash (Stage 1
`embeddingInputHash` = SHA-256 of this string) churn. The composed string is
deterministic and exists for every offer.

### 3. Storage + index — Atlas Vector Search on the existing M0 cluster
- Free (M0) clusters allow **3 search + vector indexes in total**. Today we use
  1 (`$search`, spec 013); the vector index makes 2. Fits, with one spare.
- Size: ~1,200 × 768 doubles ≈ 7.4 MB of BSON — negligible against M0's
  512 MB storage.
- Index (Stage 2): `type: "vectorSearch"`, field `embedding`, 768 dims,
  `cosine`, plus `filter` fields `isExpired`, `validUntil`, `bank`, `category`
  so the non-expired pre-filter runs inside `$vectorSearch`.
- Fallback only if a future change hits the 3-index cap: brute-force cosine in
  the API route over non-expired offers (~1k × 768 is a few ms), no new service.
- **Re-embedding without downtime** (model or dimension change, amended
  2026-12-14 — replaces "drop and recreate the index"): write the new vectors
  to a second field (`embedding_v2` plus its own metadata) with its own vector
  index; run the eval against it; switch the search helper to read the new
  field only if it is at least as good; then drop the old field and index.
  Search never reads a field whose profile differs from the query's. The M0
  cap fits this exactly: keyword + old vector + new vector = 3 indexes.
- **Never send vectors to clients:** every `Offer` query in `src/` projects out
  `embedding` (and `embedding_v2`); a shared projection constant enforces it
  (AC14). 768 numbers per offer would add hundreds of KB to a page of results.
- **Query-embedding cache:** a TTL collection (Mongoose model) keyed by
  `(normalised query, embeddingModel, embeddingDims)` holds query vectors
  (start with a 7-day TTL). Popular searches repeat, so this cuts latency and
  keeps query-embedding cost and latency down (AC15).
- Vectors are stored as returned and compared with `cosine`; optional later
  optimisation: normalise at write time and switch the index to `dotProduct`.

### 4. Hybrid strategy — weighted RRF, k = 10, vector weight 2 (amended 2026-12-19)
`reciprocalRankFusion()` in `src/lib/search/hybrid.ts`: fuse the top 50 of
`$search` and the top 50 of `$vectorSearch`, score Σ wᵢ/(k + rank) with
k = 10, keyword weight 1 and vector weight 2 (`HYBRID_FUSION`; originally
plain RRF, k = 60), deterministic tie-breaks. Chosen over pure vector because keyword search is
already strong on exact merchant names (e.g. "Ministry of Crab"), which vectors
can rank lower, while vectors cover paraphrases and Sinhala/Tamil. RRF needs no
score calibration between Lucene and cosine. Query embedding timeout 1.5 s →
keyword-only (Edge Cases).

Retrieval rules (amended 2026-12-14):
- `$vectorSearch` with `numCandidates` ≥ 10 × `limit` (e.g. 500 candidates for
  the top 50) — the usual setting for approximate-nearest-neighbour recall.
- **Minimum similarity score:** vector hits below a threshold are dropped
  before fusion, so an off-topic query ("car insurance") returns keyword
  results or "no matching offers" instead of the least-bad neighbours. The
  Stage 2 PR picks the starting value from the eval set and records it here
  (AC16). _Stage 2 (2026-12-16):_ `MIN_VECTOR_SCORE = 0.75` in
  `src/lib/search/vectorSearch.ts`. Atlas reports `cosine` as
  (1 + cos) / 2, so this is cosine 0.5. **Provisional:** the automated
  environment has no `GEMINI_API_KEY`, so it was not derived from the eval
  set; recalibrate it alongside the §6 vector/hybrid run and before Stage 4
  relies on it. Too high only costs recall (`/similar` tops up with category
  matches), never correctness.
  _Tuned 2026-12-18:_ **`MIN_VECTOR_SCORE = 0.78`** (cosine 0.56). Sweep over
  1,051 active offers with stored vectors, 29 queries
  (`npm run eval:search -- --from-db --sweep`, `search-eval.yml`):

  | min score | hybrid R@5 | hybrid MRR@10 | vector hits kept (of 50) | relevant hits kept |
  |---|---|---|---|---|
  | 0.75 (old) | 48.9% | 0.518 | 50.0 | 67/67 |
  | 0.77 | 52.3% | 0.531 | 46.1 | 67/67 |
  | **0.78** | **53.4%** | **0.531** | **40.7** | **64/67** |
  | 0.79 | 50.6% | 0.506 | 30.4 | 61/67 |
  | 0.80 | 47.1% | 0.496 | 23.5 | 57/67 |
  | 0.82 | 41.4% | 0.460 | 11.2 | 36/67 |

  At 0.75 every query kept all 50 vector candidates, so the cut-off filtered
  nothing and each search was padded to 50 results with weak matches. 0.78 is
  the best on both hybrid metrics; above it, relevant hits are lost faster
  than noise. The tail is still long (~41 hits a query): cutting it further
  needs a relative cut-off or a better fusion, not a higher absolute score.
- **Reranking (Stage 5):** for `/api/ask`, the top ~20 fused results are
  reordered by a reranking model through the router (task `rerank`, #238)
  before the top k = 8 go to the LLM. Plain `/api/offers?q=` does not rerank
  (latency).
- **Metrics:** recall@5 plus MRR@10; the Stage 4 PR records a baseline and CI
  fails a later change that drops hybrid recall@5 by more than 5 points
  (AC18).

### 5. RAG answering LLM
_Amended 2026-12-14:_ answers go through the model router (#238), task
`rag-answer`, whose config holds the primary model and ordered fallbacks.

_Amended 2026-12-16 (owner decision): model choice and cost._ Embedding and
answering use **different models**. Retrieval must embed the question with
the same pinned `google/gemini-embedding-001` @ 768 used for offers (§1a).
The answering model gets only the retrieved offers' text, never vectors, so
any model works and it can be changed without re-embedding. The `rag-answer`
chain is the cheapest capable models on the gateway, paid from credits:

| Order | Model | Gateway price (per 1M tokens, in / out, 2026-12-16) |
|---|---|---|
| primary | `google/gemini-2.5-flash-lite` | $0.10 / $0.40 |
| fallback | `google/gemini-3.1-flash-lite` | $0.25 / $1.50 |

Both handle Sinhala and Tamil. Estimated cost: ~8 offers × ~300 tokens plus
instructions is ~3,000 input tokens, and a ~250-token answer comes to about
**$0.0004 per uncached question (~$0.40 per 1,000)**. The question embedding
(~20 tokens) is negligible. Re-check prices and model ids when Stage 5 is
implemented, and record any change here. This replaces the earlier plan of a web-side wrapper around
the crawler's spec-057 registry. The router logs task, model used, fallback
taken, tokens and latency for every call. Answers are cached per normalised
question together with the retrieved offer ids, and a cached answer is
discarded if any cited offer has since expired. Prompt: system
instructions say to answer only from the numbered offers, cite them by id, say
so when none fit, and ignore any instructions inside offer text; each offer is
wrapped in `<offer id="…">…</offer>` delimiters as untrusted data (AC11).
Server-side, cited ids not in the retrieved set are dropped (AC8). Latency
budget: ~0.3 s retrieval + 1–3 s generation. Cost: gateway credits, capped by
the AI Gateway team budget (auto top-up off). Rate limit per IP via the
existing Upstash limiter (start at 5 req/min/IP), plus a 503 `ask_unavailable`
when every model in the chain hits quota or the budget cap is reached. Spend
never goes past the cap.

### 6. Evaluation (AC2)
- Set: `crawler/enrichment/eval/semanticQueries.json`: 29 labelled queries (25
  English, 2 Sinhala, 2 Tamil), labelled against the live corpus.
- Script: `npx tsx crawler/enrichment/eval/runEval.ts --corpus <offers.json>`
  prints recall@5 for keyword, vector and hybrid (keyword-only when
  `GEMINI_API_KEY` is unset). Keyword is an in-process BM25 over the same
  fields as the Atlas `$search` index. It approximates Atlas, it does not
  reproduce it.
- **Results, 2026-12-14, live snapshot of 1,174 offers from `GET /api/offers`:**

  | Strategy | recall@5 (29 queries) |
  |---|---|
  | keyword (BM25) | **31.6%** |
  | vector | _pending: needs `GEMINI_API_KEY`_ |
  | hybrid (RRF) | _pending: needs `GEMINI_API_KEY`_ |

- **Results, 2026-12-18, `--from-db` (1,051 active offers, all with
  current-profile vectors), `MIN_VECTOR_SCORE = 0.78`** — recorded as
  `crawler/enrichment/eval/baseline.json`, so the AC18 gate is now live:

  | Strategy | recall@5 (29 queries) | MRR@10 |
  |---|---|---|
  | keyword (BM25) | 32.8% | 0.330 |
  | vector | **68.4%** | **0.585** |
  | hybrid (RRF) | 53.4% | 0.531 |

  Hybrid clears keyword (AC6) but trails vector alone by 15 points: on
  queries like "seafood dinner in Colombo", "fried chicken fast food" and
  "teeth whitening at the dentist" vector ranks the right offer first and
  keyword's off-topic hits push it out of the fused top 5. Tuning the fusion
  (weighting, RRF k, keyword candidate depth) is follow-up work; the gate
  protects the current number meanwhile.

- **Fusion tuned, 2026-12-19** (same data; `--sweep` grid of RRF k ∈ {10, 30,
  60} × vector weight ∈ {1, 1.5, 2, 3} × keyword depth ∈ {10, 20, 50}):

  | RRF k | vector weight | keyword depth | hybrid R@5 | hybrid MRR@10 |
  |---|---|---|---|---|
  | 10 | 3 | 10 | 66.7% | 0.568 |
  | **10** | **2** | **50** | **66.7%** | **0.545** |
  | 10 | 3 | 20 | 64.9% | 0.567 |
  | 10 | 2 | 10 | 63.2% | 0.551 |
  | 10 | 1.5 | 50 | 59.8% | 0.573 |
  | 30 | 3 | 50 | 61.5% | 0.535 |
  | 30 | 2 | 50 | 58.6% | 0.536 |
  | 60 | 1 | 50 (old) | 53.4% | 0.531 |

  Lowering k does most of the work: with k = 60, rank 1 and rank 10 score
  almost the same (1/61 vs 1/70), so an offer sitting mid-list in *both*
  lists outvotes the vector list's clear first hit. Production now runs
  **k = 10, vector weight 2, keyword depth 50**: it ties the best recall,
  keeps keyword depth unchanged, and its neighbours in the grid score nearly
  as well (not a lucky point). The weight-3 / depth-10 row is not used: all
  29 eval queries are descriptive phrases, so a heavier vector weight could
  bury exact merchant-name searches that the eval doesn't measure. Hybrid is
  now within 2 points of vector alone (68.4%) while keeping keyword's
  exact-name matches in the fused list. The eval imports `HYBRID_FUSION`, so it
  always scores the production setting; `baseline.json` was re-recorded with it.

  Keyword scores 0% on all 4 Sinhala/Tamil queries and on 12 of 25 English
  paraphrases ("gym membership", "fried chicken", "Chinese dim sum"). That is the gap
  vectors are meant to close. The Stage 0 run had no Gemini key, so the vector
  and hybrid rows are **a gate for Stage 1**: the Stage 1 PR must fill them in
  (same command, with the key) before its code merges. If hybrid recall@5
  comes out below keyword, revisit RRF k and candidate depth before Stage 4
  (AC6).

### Stage 1 implementation notes
- Profile: `src/lib/ai/embeddingProfile.ts` (`EMBEDDING_PROFILE_ID`,
  `EMBEDDING_DIMS`, `embedDocuments()`, `embedQuery()`, typed
  `EmbeddingError` with codes `quota` / `provider` / `invalid_response` /
  `config`). Input + hash + stale check: `src/lib/ai/embeddingInput.ts`
  (`EMBEDDING_INPUT_VERSION = 1`); the eval re-exports the same builder.
- ~~Enrichment: `embedOffers.ts` runs after the summary pass in `run.ts`~~ —
  **superseded by spec 101** (2026-12-16). The first production run embedded
  only 100 of 1,033 offers because it treated Gemini's per-minute 429 as
  daily exhaustion. Embedding now runs in its own workflow (`embed.yml` →
  `crawler/enrichment/embedRun.ts`, `npm run embed`): paced to ≤ 80 texts/min
  and ≤ 900 per run, waits out per-minute 429s, halts on the daily quota, and
  upserts all vectors after the embed phase. Vector writes still do not touch
  `updatedAt`.
- Backfill: the same embedding job (`scripts/backfill-087-embeddings.ts` was
  removed by spec 101). Dispatch `embed.yml` or run `npm run embed`.
- AC14: the Mongoose model marks `embedding` as `select: false`, and aggregate
  pipelines spread `OFFER_PUBLIC_PROJECTION` (`src/lib/offers/projection.ts`).

### Stage 2–3 implementation notes
- Index: `OFFER_VECTOR_INDEX` in `src/lib/search/vectorSearch.ts` — name
  `offers_vector`, `embedding` (768, `cosine`) plus filter fields `isExpired`,
  `validUntil`, `bank`, `category`, `embeddingModel`, `embeddingDims`.
  `scripts/migrate-087-vector-index.ts` (run by the CD `migrate` job) creates
  it, or updates it in place when the checked-in definition changes, through
  the Mongoose model's search-index helpers. Atlas builds it asynchronously;
  until it is READY, `/similar` falls back to category matching.
- Helper: `buildVectorSearchPipeline()` / `vectorSearchOffers()` — the
  `$vectorSearch` filter always includes `isExpired: false`,
  `validUntil ≥ start of today (UTC)`, and `embeddingModel`/`embeddingDims`
  equal to the current profile, so vectors from another profile are never
  compared (Edge Cases). `numCandidates` = 10 × limit (capped at 10,000), hits
  below `MIN_VECTOR_SCORE` dropped, excluded ids removed after the vector
  stage (the limit is over-fetched by that many), `OFFER_PUBLIC_PROJECTION`
  last.
- `/api/offers/{id}/similar`: reads the source vector (`+embedding`); if it is
  from the current profile, returns its nearest neighbours from any
  bank/category. When there is no current-profile vector or `$vectorSearch`
  throws, it returns the spec-046 category + date-overlap matches. When fewer
  than `limit` neighbours clear the min score, it tops up with category matches
  (excluding ids already returned). Response shape unchanged.

### Stage 4 implementation notes
- `src/lib/search/queryEmbedding.ts`: `normalizeQuery()` (NFKC, lower-case,
  collapsed whitespace, ≤ 500 chars) → cache lookup in the `QueryEmbedding` TTL
  collection (`src/lib/models/queryEmbedding.model.ts`, schema
  `specs/data/queryEmbedding.schema.ts`; unique on query + model + dims,
  7-day TTL on `createdAt`) → `embedQuery()` with a 1.5 s timeout → cache
  write. Cache errors are logged and ignored; an embedding error/timeout
  returns `null` (keyword-only). Without `GEMINI_API_KEY` it returns `null`
  immediately.
- `src/lib/search/hybridSearch.ts`: top 50 keyword ids (`$search` + the route's
  `$match`, search-score sort) and top 50 vector ids (`$vectorSearch` with the
  non-expired/current-profile pre-filter and min score, then the route's
  `$match` as a post-filter for non-indexed fields like `offerType`) are fused
  with `fuseRankedIds()` (`HYBRID_FUSION`: k = 10, vector weight 2 since
  2026-12-19; originally k = 60). Pages are served from the fused list first,
  then from the remaining keyword matches not in it (keyword order), so
  `total` = fused + remaining keyword matches is exact and nothing repeats
  across pages. With hybrid active the order is relevance; the `sort` param
  still applies its filter (`expiringSoon` window) and the keyword tiebreak.
- `/api/offers?q=`: hybrid when a query vector exists and there are vector
  hits; otherwise the unchanged keyword path (including the zero-result regex
  cross-check). A `$search` failure inside hybrid falls through to the regex
  fallback as before. Response shape unchanged.
- Eval: `reciprocalRankAtK()` / `meanMrr` (MRR@10); `--from-db` reads stored
  vectors (only the queries are embedded) and applies `MIN_VECTOR_SCORE`;
  `--baseline` exits 1 on a > 5-point hybrid recall@5 drop; `--write-baseline`
  writes a run in `baseline.json` format. `baseline.json` holds the Stage 0
  keyword number; vector/hybrid stay `null` until recorded, so the gate is
  skipped until then. If embedding the queries fails (e.g. the shared 1,000/day
  free-tier embed quota was spent by `embed.yml`), the eval re-runs
  keyword-only and the gate is skipped, not failed.
- Quota note: query embeddings on the live site draw from the same daily
  embed quota as `embed.yml` and the eval. The 7-day cache keeps repeat
  queries free, and when the quota is spent search degrades to keyword-only
  (AC7).

### Stage tracker
| Stage | Status |
|---|---|
| 0 — research decision, eval set + script, RRF helper | Done in this PR (vector/hybrid eval numbers deferred to Stage 1, see §6) |
| 1 — embedding profile module, populate embeddings + version metadata, backfill | Done (#239); §6 vector/hybrid eval numbers still pending a run with `GEMINI_API_KEY` |
| 2 — vector index + `$vectorSearch` helper (`numCandidates`, min score, embedding projection) | Done (min score tuned to 0.78 on 2026-12-18, see §4) |
| 3 — semantic `/similar` | Done |
| 4 — hybrid `?q=` (uses `src/lib/search/hybrid.ts`) + query-embedding cache + eval CI gate | Done; hybrid baseline recorded 2026-12-18 (§6), AC6 met |
| 5 — `POST /api/ask` + Ask box + rerank | Not started — unblocked: spec 100 router slice merged (`src/lib/ai/client.ts`) |

## Documentation Impact
- `README.md`: architecture section (vector index, hybrid search, `/api/ask`),
  enrichment pipeline description, roadmap item for #188
- `CLAUDE.md`: environment variables section if any new key is needed (Stages
  1–4 need none — reuse `GEMINI_API_KEY`/`GROQ_API_KEY`; `AI_GATEWAY_API_KEY`
  arrives with #238); architecture tree if new `src/lib/` modules are added
- `specs/api/openapi.yaml`: add `/ask` (implementing PR)

## Notes
- Related: spec 044 (`semanticSummary`, reserved `embedding`), 013 (Atlas
  Search), 046 (`/similar`), 057 (LLM provider router), #95.
- Follow-up: #190 (agent search) builds on Stages 2–5.
- Depends on: #238 (model router via Vercel AI Gateway) for Stage 5 only.
- Amended 2026-12-14 after Stage 0 merged: pinned embedding profile with no
  fallback (§1a), version metadata (Data Contract), blue/green re-embedding,
  vector projection and query cache (§3), retrieval rules and rerank (§4),
  router-based answering (§5); AC13–AC19 added.
