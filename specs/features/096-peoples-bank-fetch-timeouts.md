# Feature: People's Bank scraper request timeouts, retries and bounded detail phase (096)

**GitHub Issue**: #225

## Status
- [x] Spec drafted
- [x] Spec reviewed — issue #225 was approved directly (no prior spec); this spec was written by `card-max-implementer` from the issue's Requirements section
- [x] Implementation started
- [x] Tests written
- [x] Done

## Purpose
On the 2026-12-10 crawler run (actions run 48645856541) People's Bank took ~27 of the
job's 29m40s and 5 categories (`online-stores`, `home-care-electronics`, `travel`,
`auto-mobile`, `installments`) plus several detail pages failed with a bare `fetch failed`.
This spec bounds the scraper's time, makes stalls diagnosable, and makes sure every
category listing is tried before any optional detail-page work.

## Diagnosis (from the run log + code)
- **Not a proxy issue.** `crawler/scrapers/peoples_bank.ts` calls `fetchHtml` from
  `crawler/utils/http.ts` directly — it never goes through `proxyFetch.ts` /
  `proxyProviders/`. No proxy provider is involved in these requests.
- **The "stalls" are the detail-page pass.** Spec 054 fetches each undated offer's own
  detail page, sequentially, *inline while iterating categories*. Restaurants (57 offers)
  → 8m26s gap ≈ 8.9s per offer; leisure (104 offers) → 16m31s gap ≈ 9.5s per offer.
  Each request includes the 1.5s politeness delay plus a slow response.
- **No request timeout.** `fetchHtml` used native `fetch` with no `AbortSignal`, so a hung
  request could wait for undici's ~5-minute default headers/body timeout.
- **The site then dropped connections**, and since remaining categories came *after*
  the long detail pass, they failed in a row (~4s each) — losing whole categories.
- **Data-loss impact is self-healing but real:** `expireStaleOffers` expires offers missing
  from a run, and `upsertOffers` sets `isExpired: false` again on the next run that sees
  them. A one-run category failure hides those offers for ~a day.

## Scope

### In Scope
- `fetchHtml(url, delayMs?, { timeoutMs? })` — optional per-request timeout via
  `AbortSignal.timeout`, throwing a new `FetchTimeoutError`. Backward compatible: no
  timeout unless requested (other scrapers unchanged).
- People's Bank scraper restructured into two phases:
  1. **Listings:** fetch all 8 category pages first (30s timeout each), retrying transient
     failures (timeout, network error, HTTP 429/5xx) up to 3 attempts with linear backoff
     (3s, 6s) — the spec 038 retry pattern. Non-transient HTTP errors (e.g. 404) fail fast.
  2. **Detail enrichment (spec 054):** afterwards, sequentially, 15s timeout each, bounded by
     a 6-minute wall-clock budget and a circuit breaker that stops after 3 consecutive
     failures. Offers that are not enriched are still returned (spec 084's date
     normalisation fills `validUntil`).
- Latency logging: every category and detail fetch logs `<label> <url> ok in <ms>ms`
  (`SLOW` suffix at ≥ 10s) or `failed after <ms>ms: <error> (cause: <undici code>)`, plus a
  detail-phase summary line and a `WARNING` naming failed categories.
- Limits exported as `DEFAULT_LIMITS` and overridable via `scrape(overrides)` for tests.

### Out of Scope
- Any other bank's scraper (they keep calling `fetchHtml` without a timeout).
- Routing People's Bank through a proxy provider (paid; not shown to be needed).
- A per-category expiry guard in `run.ts` — offers aren't tagged with their source
  category, and the existing upsert already un-expires them on the next good run.
- Parallel detail fetching (more load on a site that already drops connections).

## Data Contract
References: `specs/data/offer.schema.ts` — `ScrapedOfferSchema`. No schema change.

## API Contract
None — crawler-only change.

## UI Behaviour
None.

## Acceptance Criteria
- [x] AC1: `fetchHtml` with `timeoutMs` aborts and throws `FetchTimeoutError` ("Timed out after Nms fetching <url>"); without it no signal is passed; HTTP and network errors are rethrown unchanged.
- [x] AC2: All category listing pages are fetched before any detail page.
- [x] AC3: Category fetches use `categoryTimeoutMs` (30s); detail fetches use `detailTimeoutMs` (15s).
- [x] AC4: Transient category failures (timeout, `fetch failed`, HTTP 429/5xx) are retried up to `categoryMaxAttempts` (3) with backoff `categoryRetryBackoffMs × attempt`; a retry that succeeds keeps that category's offers.
- [x] AC5: Non-transient HTTP errors (e.g. 404, 403) are not retried.
- [x] AC6: A category that exhausts its attempts is skipped, the other categories' offers are still returned, and a `WARNING: k/8 categories failed …` line names every failed slug.
- [x] AC7: Detail enrichment stops after `detailMaxConsecutiveFailures` (3) consecutive failures (a success resets the count); every listed offer is still returned.
- [x] AC8: Detail enrichment stops once `detailBudgetMs` (6 min) has elapsed; remaining offers are returned unenriched.
- [x] AC9: Each category/detail fetch logs its URL and latency; failures log the undici `cause` code/message.
- [x] AC10: Regression fixture — the 2026-12-10 shape (5 categories `fetch failed`) returns the partial offer set without throwing.

## Test Cases

| Test | Type | AC |
|------|------|----|
| `http.test.ts` — throws FetchTimeoutError naming the URL | unit | AC1 |
| `http.test.ts` — AbortSignal only when timeoutMs set | unit | AC1 |
| `http.test.ts` — HTTP 503 / network error rethrown unchanged | unit | AC1 |
| fetches every category listing before any detail page | unit | AC2 |
| passes the category and detail timeouts to fetchHtml | unit | AC3 |
| retries a category after a timeout and keeps its offers | unit | AC4 |
| retries 'fetch failed' up to categoryMaxAttempts with linear backoff | unit | AC4 |
| does not retry a non-transient HTTP 404 | unit | AC5 |
| `isRetryableError` table | unit | AC4, AC5 |
| regression: 5 categories fail → partial offers, warning names them | unit | AC6, AC10 |
| stops detail enrichment after N consecutive failures | unit | AC7 |
| a successful detail fetch resets the counter | unit | AC7 |
| skips detail pages once the time budget is spent | unit | AC8 |
| logs URL and latency for category and detail fetches | unit | AC9 |
| logs the undici cause code; `describeError` cases | unit | AC9 |
| existing spec 054 detail-page tests (re-pointed to URL-routed mocks) | unit | AC2 (no regression) |

## Edge Cases
- Every detail page slow but succeeding: the 6-minute budget caps the phase; remaining offers fall back to spec 084's date rules.
- Site fully down: each category takes ≤ 3 × 30s + 9s backoff; worst case ≈ 14 min for 8 categories (incl. politeness delays), then 0 offers → existing `run.ts` zero-offer guard skips expiry.
- Duplicate offer across categories: de-duplicated in phase 1, so its detail page is fetched once.

## Documentation Impact
- `CLAUDE.md` — none (no new util module; `http.ts` gains an option).
- `README.md` — spec table row added.
