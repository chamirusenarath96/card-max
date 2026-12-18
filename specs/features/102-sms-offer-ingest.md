# Feature: SMS Offer Ingest, Review and Publish (102)

**GitHub Issue**: #252
**Related**: `chamirusenarath96/sms-router` spec 001 (the producer), issue
sms-router#1. Owner request, 2026-12-18.

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
Banks also send card offers by SMS. Some of them never appear on the bank websites
the crawler reads, and some are targeted at the owner's cards. The new `sms-router`
service classifies the owner's bank SMS and delivers the offers here through Upstash
QStash. This spec covers receiving those events safely, turning each SMS into a
structured offer draft, letting the owner refine it in `/admin`, and publishing it as a
normal offer. Once published, the existing enrichment and embedding jobs pick it up.

## Scope

### In Scope
- `POST /api/ingest/sms-offer`: receives offer events from QStash and stores them
  first, before any processing ("never drop")
- New Mongoose model `SmsOffer` (collection `sms_offers`) with its Zod schema in
  `specs/data/smsOffer.schema.ts`
- Extraction job `crawler/sms/extractSmsOffers.ts` (`npm run sms-offers`). It runs as a
  step in `enrich.yml` before enrichment, and can also be dispatched by hand. It turns
  `received` SMS into offer drafts with the enrichment LLM provider router
  (`crawler/enrichment/providers/router.ts`) plus the existing `parseDiscount()`
  and `normalizeOfferDates()`
- Matching each draft against existing crawled offers (same bank, same merchant ignoring
  case, overlapping validity) so the owner can link it instead of creating a duplicate
- Admin page `/admin/sms-offers`: list, edit draft fields, **Publish**, **Link to
  existing offer**, **Dismiss**
- `OfferSchema` gains `source: "crawler" | "sms"` (default `"crawler"`) and
  `smsOfferIds?: string[]`
- Masking and one-time-code guards ported from expensetracker (defence in depth;
  the router already applies them)

### Out of Scope
- Classifying SMS as offer vs transaction. That is the router's job (sms-router spec 001)
- Auto-publishing without review (see OQ-2)
- Owner-only (private) offers on the public site (see OQ-3)
- New banks. An SMS from a bank outside `BankSchema` can only be dismissed for now
- Images or links inside SMS

## Data Contract
References: `specs/data/offer.schema.ts`: `OfferSchema` (adds `source`, `smsOfferIds`);
new `specs/data/smsOffer.schema.ts`.

**Inbound event** (sms-router FR-011; same Zod shape in both repos, `specVersion: 1`):
```ts
{ specVersion: 1, eventId: string /* sha256 hex */, sender: string /* ≤ 64 */,
  body: string /* masked, 1–2000 */, receivedAt: string /* ISO with offset */,
  ruleId: string, rulesVersion: number }
```

**`SmsOfferSchema`** (`sms_offers`):
| Field | Type | Notes |
|---|---|---|
| `eventId` | string, **unique** | Idempotency for QStash redeliveries |
| `bodyHash` | string, indexed | SHA-256 of the masked body, lower-cased with whitespace collapsed. A bank resending the same promo → same hash |
| `sender` | string | As received |
| `bank` | `BankSchema` \| null | From `crawler/sms/senderBanks.ts` (sender ID → bank). Null = unknown |
| `bodyMasked` | string | Never logged |
| `receivedAt`, `lastSeenAt` | Date | |
| `seenCount` | int ≥ 1 | Incremented for each resend with the same `bodyHash` |
| `ruleId`, `rulesVersion` | string, int | From the router, for auditing classification |
| `status` | `received` → `extracted` \| `not_offer` \| `failed` → `published` \| `linked` \| `dismissed` | |
| `draft` | partial `OfferInput` | Extracted fields: `merchant`, `title`, `description`, `discountLabel`, `offerType`, `discountPercentage`, `category`, `validFrom`, `validUntil` (+ `…Inferred`), `applicableWeekdays` |
| `matchOfferIds` | string[] | Candidate crawled offers (≤ 3) |
| `offerId` | string \| null | The offer that was published or linked |
| `error` | string \| null | Extraction failure reason (no body text) |
| `extractorVersion` | int | Bumped when the prompt or schema changes; allows re-extraction |

**Publishing** creates an offer through the existing `upsertOffers()` path with
`source: "sms"`, `smsOfferIds: [id]` and `sourceUrl` set to the bank's offers listing
URL from `crawler/sms/bankOfferPages.ts`. The owner can edit `sourceUrl` before
publishing, so `sourceUrl` stays required. `enrichmentStatus` is set to `"pending"`.

## API Contract

### Endpoints
```
POST /api/ingest/sms-offer      caller: QStash (on behalf of sms-router)
```
To be added to `specs/api/openapi.yaml`.

- **Auth**: the `Upstash-Signature` JWT, verified with `@upstash/qstash` `Receiver`
  (`QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`) against the **raw** body
  and `url = SMS_OFFER_INGEST_URL` (the exact public URL the router publishes to).
  No session and no rate limiter: the signature is the gate.
- **Responses** (status codes follow QStash's retry rules):
  - `201 {id, status:"received"}`: new SMS stored
  - `200 {id, status:"duplicate"}`: same `eventId` already stored, **or** same
    `bodyHash` already stored (in that case `seenCount++` and `lastSeenAt` are updated)
  - `401 {error:"invalid signature"}`: QStash retries, then the message goes to the
    DLQ (which surfaces a misconfiguration)
  - `489` + header `Upstash-NonRetryable-Error: true`, body `{error:"invalid payload"}`:
    the Zod check failed, or the body still looks like an OTP or an unmasked number.
    QStash does not retry and sends the message straight to the DLQ
  - `503 {error:"storage unavailable; retry"}`: MongoDB not reachable; QStash retries

## UI Behaviour
`/admin/sms-offers` (behind the existing admin auth in `src/app/admin/layout.tsx`;
link added to `AdminSidebar.tsx`):
- Tabs: **To review** (`extracted`), **Needs attention** (`failed`, `not_offer`,
  unknown bank), **Done** (`published`, `linked`, `dismissed`)
- Each row shows: bank, received date, `seenCount`, the masked SMS text, the draft fields
  in an editable form, and any candidate crawled offers (title, merchant, validity, link)
- Actions:
  - **Publish**: validates the draft against `OfferInputSchema`, upserts the offer,
    sets the status to `published` and shows a link to the offer page
  - **Link**: adds the SMS id to the chosen offer's `smsOfferIds` and sets the status
    to `linked`. The crawled offer's content is not changed
  - **Dismiss**: sets the status to `dismissed`
  - **Re-extract**: sets the status back to `received`
- Public offer pages: an offer with `source: "sms"` shows a small "From bank SMS" badge.
  Nothing else changes for visitors

## Acceptance Criteria
- [ ] AC1: A valid signed event with a new `eventId` creates a `received` SmsOffer and returns 201
- [ ] AC2: The same `eventId` again → 200 `duplicate`, no new document
- [ ] AC3: A new `eventId` with the same normalised body → 200 `duplicate`; `seenCount` becomes 2 and `lastSeenAt` is updated
- [ ] AC4: A missing or invalid `Upstash-Signature` → 401 and nothing stored. Verification uses the raw body
- [ ] AC5: A body failing Zod, or containing an OTP or a 13–19 digit card number → 489 with `Upstash-NonRetryable-Error: true`, nothing stored
- [ ] AC6: MongoDB connection failure → 503
- [ ] AC7: `sender` maps to `bank` through `senderBanks.ts`; an unknown sender gives `bank: null`
- [ ] AC8: The extraction job turns `received` items into `extracted` with a draft that passes `ScrapedOfferSchema` after `parseDiscount()` and `normalizeOfferDates()`. Missing validity uses the spec 084 fallback rule and sets the `…Inferred` flags
- [ ] AC9: The extraction job marks non-offers (LLM says it is not an offer) `not_offer`, and provider errors `failed` with an `error` that has no body text. One failure doesn't stop the batch
- [ ] AC10: Extraction stays within the enrichment provider router's pacing and quotas; a per-day quota stop leaves the rest `received` for the next run
- [ ] AC11: A draft for the same bank and merchant (ignoring case) as a non-expired crawled offer with overlapping validity lists that offer in `matchOfferIds` (max 3)
- [ ] AC12: **Publish** creates an Offer with `source:"sms"`, `smsOfferIds`, `enrichmentStatus:"pending"` and a valid `sourceUrl`; the SmsOffer becomes `published` with `offerId`
- [ ] AC13: **Link** adds the SMS id to the chosen offer's `smsOfferIds` without changing its content; the SmsOffer becomes `linked`
- [ ] AC14: **Dismiss** and **Re-extract** set the expected status
- [ ] AC15: Publishing a draft that fails `OfferInputSchema` shows field errors and stores nothing
- [ ] AC16: Admin actions require an admin session (401 otherwise)
- [ ] AC17: No API response or log line contains `bodyMasked` except the admin list
- [ ] AC18: Existing crawler offers get `source: "crawler"` by default (schema default; no migration needed for reads). The public API and the `OFFER_PUBLIC_PROJECTION` include `source`
- [ ] AC19: Offer detail shows the "From bank SMS" badge only for `source:"sms"`

## Test Cases

| Test | Type | AC |
|------|------|----|
| new signed event stored, 201 | unit (`route.test.ts`, Receiver + model mocked) | AC1 |
| duplicate eventId → 200 | unit | AC2 |
| duplicate bodyHash → seenCount++ | unit | AC3 |
| bad / missing signature → 401, raw body passed to Receiver | unit | AC4 |
| invalid payload / OTP / PAN → 489 + header | unit | AC5 |
| DB down → 503 | unit | AC6 |
| senderBanks mapping table | unit (`senderBanks.test.ts`) | AC7 |
| extraction happy path with fixture SMS (LLM mocked) | unit (`extractSmsOffers.test.ts`) | AC8 |
| not_offer and failed paths, batch continues | unit | AC9 |
| per-day quota stop | unit | AC10 |
| matching candidates | unit | AC11 |
| publish / link / dismiss / re-extract actions | unit (route or server action tests) | AC12–AC14 |
| invalid draft shows errors | component (`SmsOfferRow.test.tsx`) | AC15 |
| actions without session → 401 | unit | AC16 |
| logger capture has no body text | unit | AC17 |
| source default + projection | unit | AC18 |
| badge renders only for sms offers | component | AC19 |
| admin page lists items or shows empty state | e2e (`e2e/admin-sms-offers.spec.ts`, resilient pattern) | — |

Fixtures in `crawler/sms/__fixtures__/` are **invented and masked**: no real card,
account or phone numbers, and no names.

## Edge Cases
- QStash redelivers after a timeout: `eventId` unique index → duplicate (AC2)
- The bank resends the same promo daily: `bodyHash` → one item with `seenCount` (AC3)
- Unknown sender → `bank: null`, shown under "Needs attention"; Publish is disabled until a bank is chosen
- The router misclassifies a transaction as an offer → the extractor marks it `not_offer`, and the owner sees it under "Needs attention" (it can be reported back to the router as a fixture)
- Offer with only a weekday rule ("every Friday") → `applicableWeekdays` through the existing weekday parser
- Draft merchant empty → Publish blocked by `OfferInputSchema` (merchant min 1)
- `sourceUrl` missing for a bank in `bankOfferPages.ts` → the owner must enter one

## Documentation Impact
- `CLAUDE.md`: Architecture tree (`/src/app/api/ingest/sms-offer`, `/crawler/sms/`,
  `/src/app/admin/sms-offers`); Environment Variables (`QSTASH_CURRENT_SIGNING_KEY`,
  `QSTASH_NEXT_SIGNING_KEY`, `SMS_OFFER_INGEST_URL`); a note that `enrich.yml` runs SMS extraction first
- `README.md`: a "Bank SMS offers" section with a short flow diagram
  (iPhone → sms-router → QStash → card-max → review → publish) linking to sms-router's README
- `specs/api/openapi.yaml`: the new endpoint
- `.env.example`: the three new variables

## Open Questions (owner)
- **OQ-1: Extraction timing.** Option A: extract in the daily `enrich.yml` run, which
  reuses the provider pacing and needs no LLM key on Vercel. Option B: extract right away
  in the request (Next.js `after()`), which needs an LLM key in Vercel.
  **Recommendation: A.** Offers aren't urgent, and the job can be dispatched by hand.
- **OQ-2: Auto-publish.** Should drafts that match a crawled offer, or have every field
  filled, publish without review? **Recommendation: no for now.** Review everything for a
  month, then decide using the `published` vs `dismissed` counts.
- **OQ-3: Targeted offers.** Some SMS offers are only for the owner's cards ("for
  selected cardholders"). Publishing them shows them to everyone on the public site.
  **Recommendation:** the owner decides per item (Publish vs Dismiss). A real
  owner-only visibility flag would be a later spec.
- **OQ-4: Bank offer pages for `sourceUrl`.** Use each scraper's listing URL as the
  default. **Recommendation: yes**; `bankOfferPages.ts` reuses the URLs in the scrapers.

## Notes
- Deploy this before sms-router Stage A, or offer events will retry and end up in the QStash DLQ.
- Set `SMS_OFFER_INGEST_URL` to the production URL exactly as the router publishes to it.
  The QStash signature's `sub` claim is that URL, and a redirect (for example from apex
  to `www`) breaks verification (QStash docs, "Verify Signatures").
- Masking and OTP helpers: port `mask.ts` and `otp.ts`, with their tests, from
  expensetracker `src/server/privacy/` into `src/lib/privacy/`. Keep them identical to
  the router's copies.
