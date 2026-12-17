# Feature: Dedicated Offer Embedding Job, Paced to the Gemini Free Tier (101)

**Related**: #188 (spec 087, Stage 1 follow-up)

## Status
- [x] Spec drafted
- [x] Spec reviewed (requested by the owner in session, 2026-12-16)
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
Spec 087 Stage 1 embedded offers at the end of the enrichment run. On the first
production run (2026-12-16) it embedded one batch of 100 offers and then
stopped: Gemini's free tier allows **100 embed requests per minute** (each text
in a batch counts as one request), so the second batch got a 429 telling it to
retry in ~12 s. The run read that per-minute 429 as "quota gone for the day",
left 933 offers stale, and the backfill would have taken about 10 days.

This spec moves embedding into its own workflow that stays inside the free-tier
limits, so the backlog and each day's new and changed offers get embedded
without paid usage and without slowing or breaking enrichment.

## Scope

### In Scope
- New workflow `.github/workflows/embed.yml` ("Offer Embeddings"): runs after
  each Offer Enrichment run, on its own daily cron, and on manual dispatch
- New entrypoint `crawler/enrichment/embedRun.ts` (`npm run embed`)
- `crawler/enrichment/embedOffers.ts` becomes two phases:
  1. **Embed phase**: call the embedding API in paced batches and keep the
     vectors in memory. Nothing is written to the DB during this phase
  2. **Upsert phase**: once the embed phase ends (finished, capped or halted),
     write all collected vectors to MongoDB in chunks with `bulkWrite`
- Pacing: at most `EMBED_REQUESTS_PER_MINUTE` texts per rolling minute
  (default 80, below the 100 RPM limit)
- Per-run cap: at most `EMBED_MAX_PER_RUN` texts per run (default 900, below
  the ~1,000 requests-per-day limit). Offers over the cap are reported as
  `deferred` and picked up by the next run
- 429 handling: a per-minute 429 waits for the delay Gemini returns (or 60 s)
  and retries the same batch, up to 3 times in a row. A per-day 429 (quota id
  contains `PerDay`), or a 4th consecutive 429, stops the embed phase. Either
  way the upsert phase still writes everything embedded so far
- Embedding is removed from `crawler/enrichment/run.ts`. Enrichment no longer
  touches vectors
- `scripts/backfill-087-embeddings.ts` is removed. The job only picks up
  missing or stale vectors, so it covers both the backfill and later
  new/changed offers. To backfill on demand, dispatch the workflow or run
  `npm run embed`

### Out of Scope
- Paid tier or another embedding model or provider (087 §1a: pinned profile,
  no fallback)
- Query-time embedding (087 Stage 4). The per-run cap leaves room for queries
  under the daily limit, but query traffic is not budgeted here
- Changing which offers count as stale (087 AC17 stays as is)

## Data Contract
References: `specs/data/offer.schema.ts` — `OfferSchema` (`embedding`,
`embeddingModel`, `embeddingDims`, `embeddingInputVersion`,
`embeddingInputHash`, `embeddedAt`). No schema change.

## API Contract
None. No API route changes.

## UI Behaviour
None. `/api/offers/{id}/similar` returns more semantic results as the backlog
clears (087 Stage 3).

## Acceptance Criteria
- [x] AC1: The embedding step runs in its own workflow (`embed.yml`), triggered
  after Offer Enrichment completes, by a daily cron and by
  `workflow_dispatch`. Two runs never overlap (`concurrency` group, no cancel).
  `run.ts` no longer calls the embedding step
- [x] AC2: No rolling 60-second window gets more than
  `EMBED_REQUESTS_PER_MINUTE` texts (default 80). The batch size is
  `min(100, requestsPerMinute)`, and before each batch the job waits until the
  previous batches in the window fall outside the last 60 s
- [x] AC3: A run sends at most `EMBED_MAX_PER_RUN` texts (default 900). Stale
  offers past the cap are counted as `deferred`, not `failed`
- [x] AC4: A per-minute 429 waits the provider's retry delay (from
  `retryDelay` or "retry in Ns", plus 1 s; 60 s if none) and retries the same
  batch, up to 3 times in a row. A per-day 429, or a 4th consecutive 429,
  halts the embed phase (`halted: true`). A missing key (`config`) halts
  without retrying
- [x] AC5: Vectors are written only in the upsert phase, after the embed phase
  ends, in `bulkWrite` chunks of ≤ 100 with `timestamps: false` and full 087
  version metadata. Vectors embedded before a halt are still written. A failed
  chunk write counts that chunk as `failed`, and the other chunks are still
  written
- [x] AC6: Any non-quota provider error or invalid response skips that batch
  (counted `failed`), and the run continues with the next batch
- [x] AC7: The job exits 0 when embedding has trouble (halt, failed batches,
  failed writes). It exits 1 only when `MONGODB_URI` or `GEMINI_API_KEY` is
  missing or the DB connection fails, and that failure opens a `bug` +
  `urgent` + `enrichment` issue
- [x] AC8: `EmbeddingError` with code `quota` carries `retryAfterMs` and a
  `quotaScope` (`minute` / `day` / `unknown`), parsed from the Gemini error
- [x] AC9: Changed offers go first. An offer that already has a vector whose
  input hash, model, dims or input version no longer matches is embedded
  before never-embedded offers (new offers and the backlog), keeping DB order
  within each group. Under the per-run cap, outdated vectors are therefore
  replaced before the backlog. The run log shows both counts
- [x] AC10 (amended 2026-12-16, spec 100 embeddings slice): When
  `AI_GATEWAY_API_KEY` (or `VERCEL_OIDC_TOKEN`) is set, embedding calls go
  through Vercel AI Gateway and the defaults become 1000 texts/min and 5000
  per run. Without gateway credentials they stay on direct Gemini at 80/min
  and 900 per run. The `EMBED_*` env vars override either. `embed.yml` passes
  `AI_GATEWAY_API_KEY` and keeps `GEMINI_API_KEY` only for the unset-gateway
  case
- [x] AC11: A gateway 402, or a 403 that mentions budget or credits (the
  budget cap was reached), halts the run like a daily quota. A 401 halts like
  a missing key. The entrypoint accepts either set of credentials

## Test Cases

| Test | Type | AC |
|------|------|----|
| enrich.yml no longer embeds; embed.yml has the three triggers, the concurrency group, the pinned runner, the setup action and the failure issue | unit (`src/lib/ci/workflow.test.ts`) | AC1, AC7 |
| run.ts does not call the embedding step | unit (`crawler/enrichment/run.test.ts`) | AC1 |
| batches are `min(100, rpm)` and the job sleeps so no 60 s window exceeds rpm | unit (`crawler/enrichment/embedOffers.test.ts`, fake clock) | AC2 |
| over-cap offers are `deferred`, not sent | unit | AC3 |
| per-minute 429 → waits retryAfter + 1 s, retries the same batch, then continues | unit | AC4 |
| per-day 429 → halts immediately; vectors embedded so far are upserted | unit | AC4, AC5 |
| 4 consecutive per-minute 429s → halt | unit | AC4 |
| config error → halt with no retry | unit | AC4 |
| no DB write before the embed phase ends; chunks of ≤ 100 with metadata and `timestamps: false` | unit | AC5 |
| a failed chunk write counts as failed, and other chunks are still written | unit | AC5 |
| provider error / wrong-dimension response skips the batch | unit | AC6 |
| entrypoint: missing env → 1 without connecting; success → 0 and disconnect; embed throws → disconnect + rethrow | unit (`crawler/enrichment/embedRun.test.ts`) | AC7 |
| changed offers ordered before never-embedded; older-version vector counts as changed; capped run spends its budget on changed first | unit (`crawler/enrichment/embedOffers.test.ts`) | AC9 |
| gateway defaults (1000/min, 5000/run) apply when AI_GATEWAY_API_KEY is set | unit (`embedOffers.test.ts`) | AC10 |
| gateway transport: pinned model, 768 dims, task type, no SDK retries; 402/403-budget → day quota, 401 → config | unit (`src/lib/ai/embeddingProfile.test.ts`) | AC10, AC11 |
| entrypoint runs with only AI_GATEWAY_API_KEY | unit (`embedRun.test.ts`) | AC11 |
| `EmbeddingError` parses `retryDelay`, "retry in Ns" and `PerDay` quota ids | unit (`src/lib/ai/embeddingProfile.test.ts`) | AC8 |

## Edge Cases
- Backlog larger than the cap: each run embeds up to 900 offers. Runs happen
  after enrichment (~21:00 UTC) and on the 08:30 UTC cron, just after the
  Pacific-midnight reset of the daily quota, so the two runs normally fall in
  different quota days
- The crawler updates an offer that already has a vector (`upsertOffers` `$set`s
  fields and leaves the vector in place): the input hash no longer matches, so
  the offer is stale and goes first in the next run (AC9). Until then
  `/similar` ranks it by its previous vector. We keep that vector rather than
  removing it, because removing it would drop the offer from semantic results
  entirely. A title or merchant change creates a new document (the upsert
  match key) and expires the old one, and the vector index filters out
  expired offers
- An offer edited between the read and the write: the stored hash is the one
  from read time, so the next run sees the new text as stale and re-embeds it
- The job crashes in the embed phase: an unexpected throw still runs the upsert
  phase (`finally`), and the error is rethrown
- Embedding returns the wrong dimension: the batch is skipped, with no fallback
  (087 AC13)
- Gemini changes the free-tier limits: tune the two env vars in `embed.yml`.
  No code change needed

## Documentation Impact
- `README.md`: AI enrichment section notes the separate embedding workflow
- `CLAUDE.md`: architecture tree adds `embedRun.ts` and notes `embed.yml`
- `specs/features/087-…md`: Stage 1 notes point here

## Notes
- Free-tier numbers (100 RPM / ~1k RPD) come from the 2026-12-16 production
  429 (`EmbedContentRequestsPerMinutePerUserPerProjectPerModel-FreeTier`,
  `quotaValue: 100`) and 087 §1. The daily number has not been officially
  confirmed, so it is only enforced by the per-run cap plus the `PerDay` halt.
