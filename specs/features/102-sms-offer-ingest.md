# Feature: SMS Offer Ingest, Review and Publish (102)

**GitHub Issue**: #252
**Related**: `chamirusenarath96/sms-router` spec 001 (the producer), issue
sms-router#1. Owner request, 2026-12-18.

## Status
- [x] Spec drafted
- [x] Owner decisions recorded (2026-12-19)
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
- Admin page `/admin/sms-offers/resolve` (**Needs decision**): SMS offers that cannot
  move on without an owner decision, grouped by reason, each with the actions that
  settle it (owner request, 2026-12-19)
- Slack alert from the extraction job when SMS offers need a decision. It carries counts
  per reason and a link to the resolve page, never SMS text. Optional `SLACK_WEBHOOK_URL`;
  skipped silently when unset (owner request, 2026-12-19)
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
| `resolution` | `{ reason, since }` \| null | Set when the item needs an owner decision (see "Needs decision" below), cleared when it is settled |
| `resolutionAlertedAt` | Date \| null | When a Slack alert first covered this item; stops it being announced as new twice |

**Resolution reasons** (`resolution.reason`), computed by the ingest endpoint and the
extraction job:
| Reason | When | Actions on the resolve page |
|---|---|---|
| `unknown_bank` | `bank` is null (sender not in `senderBanks.ts`) | **Choose bank** (moves it on to extraction or review); **Dismiss** |
| `extraction_failed` | status `failed` | **Retry** (back to `received`); **Dismiss** |
| `not_offer` | the extractor judged it not an offer | **Confirm, not an offer** (dismiss; shows the masked text to copy as a router fixture); **Treat as offer** (opens an empty draft form with the SMS beside it) |
| `incomplete_draft` | the draft fails `OfferInputSchema` after the spec 084 date fallback (e.g. no merchant or category) | **Fill in and publish**; **Dismiss** |
| `possible_duplicate` | `matchOfferIds` is not empty | **Link** to one candidate; **Publish as new**; **Dismiss** |

One document `SmsOfferAlertState` (`sms_offer_alert_state`, singleton:
`lastAlertAt`, `lastOpenCount`) keeps the Slack alerts from repeating.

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
- Tabs: **To review** (`extracted` with no `resolution`), **Done** (`published`,
  `linked`, `dismissed`). Items with a `resolution` live on the resolve page instead
- Each row shows: bank, received date, `seenCount`, the masked SMS text, the draft fields
  in an editable form, and any candidate crawled offers (title, merchant, validity, link)
- Actions:
  - **Publish**: validates the draft against `OfferInputSchema`, upserts the offer,
    sets the status to `published` and shows a link to the offer page
  - **Link**: adds the SMS id to the chosen offer's `smsOfferIds` and sets the status
    to `linked`. The crawled offer's content is not changed
  - **Dismiss**: sets the status to `dismissed`
  - **Re-extract**: sets the status back to `received`

`/admin/sms-offers/resolve` (**Needs decision**, sidebar entry with a count badge of
open items):
- One section per resolution reason (table above), oldest first, each with the age of
  the item, bank (or "unknown"), sender, `seenCount` and the masked SMS text
- Each item shows only the actions for its reason. When an action settles it, the item
  leaves the page with no reload, and the badge count drops
- Empty state: "Nothing needs a decision" (`data-testid="resolve-empty"`)
- All actions are server actions or `/api/admin/sms-offers/*` routes behind the admin
  session. Every action records `resolvedAt` and the action taken on the SmsOffer

**Slack alert** (in `crawler/sms/extractSmsOffers.ts`, after each run):
- When at least one open item has `resolutionAlertedAt: null`, post one message to
  `SLACK_WEBHOOK_URL`, for example: "card-max: 3 SMS offers need a decision
  (unknown bank 1, possible duplicate 2). Resolve: <ADMIN_BASE_URL>/admin/sms-offers/resolve".
  Then set `resolutionAlertedAt` on the items it covered
- Reminder: if open items remain, none are new, and `lastAlertAt` is more than 7 days
  ago, post "card-max: N SMS offers still need a decision (oldest X days)"
- Never more than one message per run. The message holds counts, reasons and the link
  only: never SMS text, sender IDs or merchant names
- A Slack failure is logged and never fails the job or the extraction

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
- [ ] AC20: Each resolution reason is set in the case its table row describes, and cleared when the item is settled
- [ ] AC21: `/admin/sms-offers/resolve` lists open items grouped by reason, oldest first, with only that reason's actions; the empty state shows when there are none
- [ ] AC22: Each resolve action (choose bank, retry, confirm not an offer, treat as offer, fill in and publish, link, publish as new, dismiss) gives the expected status, clears `resolution` and records `resolvedAt`
- [ ] AC23: The sidebar badge shows the number of open items, and is hidden at 0
- [ ] AC24: The extraction job posts exactly one Slack message when new items need a decision, with counts per reason and the resolve link; it then sets `resolutionAlertedAt`
- [ ] AC25: No message when there are no new items, except the 7-day reminder; never more than one message per run
- [ ] AC26: Slack message text never contains SMS text, sender IDs or merchant names
- [ ] AC27: `SLACK_WEBHOOK_URL` unset → no call; a Slack error → logged, job still exits 0
- [ ] AC28: Resolve actions require an admin session (401 otherwise)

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
| resolution reason set/cleared per case | unit (`resolution.test.ts`) | AC20 |
| resolve page groups, orders, shows reason-specific actions, empty state | component (`ResolveList.test.tsx`) | AC21, AC23 |
| each resolve action | unit (action/route tests) | AC22, AC28 |
| Slack alert new items / reminder / one per run | unit (`slackAlert.test.ts`, fetch mocked) | AC24, AC25 |
| Slack text has no SMS text, sender or merchant | unit | AC26 |
| webhook unset / Slack error | unit | AC27 |
| resolve page renders list or empty state | e2e (`e2e/admin-sms-offers-resolve.spec.ts`, resilient pattern) | AC21 |
| admin page lists items or shows empty state | e2e (`e2e/admin-sms-offers.spec.ts`, resilient pattern) | — |

Fixtures in `crawler/sms/__fixtures__/` are **invented and masked**: no real card,
account or phone numbers, and no names.

## Edge Cases
- QStash redelivers after a timeout: `eventId` unique index → duplicate (AC2)
- The bank resends the same promo daily: `bodyHash` → one item with `seenCount` (AC3)
- Unknown sender → `bank: null`, listed on the Needs decision page as `unknown_bank` until a bank is chosen
- The router misclassifies a transaction as an offer → the extractor marks it `not_offer`, and it appears on the Needs decision page as `not_offer` (the masked text can be copied into a router fixture)
- Offer with only a weekday rule ("every Friday") → `applicableWeekdays` through the existing weekday parser
- Draft merchant empty → Publish blocked by `OfferInputSchema` (merchant min 1)
- `sourceUrl` missing for a bank in `bankOfferPages.ts` → the owner must enter one
- An item has two reasons (unknown bank and a failed extraction): use the first in the
  table order, so the bank is chosen first, then the next reason is computed
- The bank resends an SMS that is already in Needs decision: `seenCount++`, no new item, no new alert
- Slack webhook revoked → logged each run until fixed; the badge still shows the count

## Documentation Impact
- `CLAUDE.md`: Architecture tree (`/src/app/api/ingest/sms-offer`, `/crawler/sms/`,
  `/src/app/admin/sms-offers`); Environment Variables (`QSTASH_CURRENT_SIGNING_KEY`,
  `QSTASH_NEXT_SIGNING_KEY`, `SMS_OFFER_INGEST_URL`, `SLACK_WEBHOOK_URL` (optional, Slack
  incoming webhook; GitHub Actions secret for `enrich.yml`), `ADMIN_BASE_URL` (for the link
  in the alert)); the resolve page in the admin section; a note that `enrich.yml` runs SMS extraction first
- `README.md`: a "Bank SMS offers" section with a short flow diagram
  (iPhone → sms-router → QStash → card-max → review → publish) linking to sms-router's README
- `specs/api/openapi.yaml`: the new endpoint
- `.env.example`: the five new variables

## Owner Decisions (2026-12-19: "agree with all recommendations")
- **OQ-1 → A**: extraction runs in the daily `enrich.yml` run (and on manual dispatch); no LLM key on Vercel.
- **OQ-2 → No auto-publish** for now. Review everything for a month, then decide using the
  `published` vs `dismissed` counts.
- **OQ-3 → Decide per item** (Publish vs Dismiss). Owner-only visibility would be a later spec.
- **OQ-4 → Default `sourceUrl`** is the bank's listing URL from the scrapers (`bankOfferPages.ts`); editable before publishing.
- **New**: a dedicated **Needs decision** page and a **Slack alert** when SMS offers need a decision (added to scope above).
- Offer SMS samples for the extraction fixtures will come from the owner later (same
  samples as sms-router OQ-2). Until then, use invented fixtures only.

## Notes
- Deploy this before sms-router Stage A, or offer events will retry and end up in the QStash DLQ.
- Set `SMS_OFFER_INGEST_URL` to the production URL exactly as the router publishes to it.
  The QStash signature's `sub` claim is that URL, and a redirect (for example from apex
  to `www`) breaks verification (QStash docs, "Verify Signatures").
- Masking and OTP helpers: port `mask.ts` and `otp.ts`, with their tests, from
  expensetracker `src/server/privacy/` into `src/lib/privacy/`. Keep them identical to
  the router's copies.
