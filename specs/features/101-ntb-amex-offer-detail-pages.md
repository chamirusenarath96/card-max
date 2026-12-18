# Feature: Full offer details from NTB and Amex detail pages (101)

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
Nations Trust Bank and American Express (NTB) offers show far less information than the
bank's own offer page. Both scrapers build every offer from the **listing card** only
(merchant, a one-line headline such as "Up to 45% Savings", and a validity line) and never
open the offer's detail page, where the real terms live (per-product discounts, exclusions,
showrooms, the exact redemption days). For NTB this also means the title and description are
the same headline (shown twice in the UI), split validity such as
"Valid till 3 to 6 and 28 to 31 December" is lost (the offer shows as "Ongoing"), and a
`Jewellery` card lands in `other`.

Example (Raja Jewellers, observed 2026-12-15):

| | Listing card | Detail page |
|---|---|---|
| NTB `nationstrust.com/promotions/what-s-new` → `/promotions/up-to-45-savings` | `<h6>Raja Jewellers</h6><h5>Up to 45% Savings</h5><small>Valid till 3 to 6 and 28 to 31 December</small>` | `.description-block`: "Up to 45% savings with American Express and Mastercard Credit Cards / Up to 45% discount on Diamond jewellery / Up to 35% discount on color stone / workwear jewellery / Offer is not valid on discounted items, gold coins, gold bars and gold biscuits / Showrooms: Colombo, Negombo, Kandy, Kiribathgoda / Valid from 3 to 6 and 28 to 31 December" |
| Amex `/en/offers/installment-offers` → `/en/offers/installment-offers/raja-jewellers` | `Raja Jewellers … Valid till 31st December 2026` | `#nav-home .offerdetail-text`: same terms, "Valid till 3rd to 6th and 28th to 31st December" |

## Scope

### In Scope
- NTB (promo-card path) and Amex: after parsing the listing, fetch each offer's detail page
  and use its offer text (structure-preserving, spec 090) as `description`
- A shared detail-page fetch helper: bounded concurrency, per-page timeout, early stop when the
  site starts failing/blocking, failures fall back to the card-only offer
- Detail pages are fetched **directly only — never through a proxy provider**. Spec 079 skipped
  detail pages because each would cost a Bright Data request; as of 2026-12-15 both listings are
  fetched directly from the CI runner (`[ntb] HTTP path`, `[amex] Starting scrape via HTTP`), so
  direct detail fetches cost nothing. When NTB's listing itself needed a proxy, detail fetches
  are skipped entirely (card-only, as today)
- NTB card fallback description: when the detail page is unavailable, the description is the
  card headline plus the card's validity line (so date normalisation can read it), not the
  headline alone
- Date parsing: split day ranges / day lists sharing one month —
  "3 to 6 and 28 to 31 December", "3rd to 6th and 28th to 31st December",
  "5th, 12th and 19th December 2026" — give `validFrom` = first day, `validUntil` = last day,
  and date normalisation stores the exact days as `applicableDates` (so date filters only match
  redeemable days)
- NTB category: map the card's `tag` directly (Jewellery/Clothing → shopping,
  Hotels & Resorts → travel, Homecare & Electronics → homecare, Supermarket → groceries, …),
  falling back to keyword detection, which also learns `jewel*` → shopping
- Amex card fallback: a bare "..." placeholder in the card text is not treated as conditions text

### Out of Scope
- NTB's legacy campaign-table path and the Crawlee fallback (unchanged)
- Amex "TERMS & CONDITIONS" tab (general boilerplate, identical across offers)
- Skipping detail fetches for unchanged offers (would need DB state in the scraper; revisit if
  crawl time becomes a problem — ~600 extra direct requests at concurrency 4 ≈ 1–2 min)
- Other banks

## Data Contract
References: `specs/data/offer.schema.ts` — `ScrapedOfferSchema`, `OfferInputSchema`
(`description` ≤ 2000 via `truncateDescription`, `applicableDates` "YYYY-MM-DD" strings).
No schema change. `applicableDates` may now be set without `applicableWeekdays`
(the API's date filters already treat `applicableDates` independently — `src/lib/offers/dateFilters.ts`).

Detail-page content selectors:

| Bank | Container | Notes |
|---|---|---|
| NTB | `<div class="description-block">` | `<p>` per line |
| Amex | `<div class="… offerdetail-text">` inside `#nav-home` | `<p>` + `.ewa-rteLine` divs, nested |

## API Contract
None — crawler-only change.

## UI Behaviour
No UI change. The offer detail page now shows the bank's full offer text, real validity
(e.g. 3 Dec – 31 Dec with only 3–6 and 28–31 redeemable) and the right category.

## Acceptance Criteria
- [ ] AC1: NTB — for each promo card, the scraper fetches the card's detail page and sets
  `description` to the structured text of `.description-block`; title/merchant/sourceUrl/image
  still come from the card
- [ ] AC2: NTB — when a detail page fails, times out, is a block page, or has no
  `.description-block`, the card's offer is still returned with `description` = headline +
  validity line
- [ ] AC3: NTB — detail pages are never fetched through a proxy provider; when the listing was
  fetched through a proxy, no detail pages are fetched
- [ ] AC4: NTB — the card tag maps to a category (Jewellery → `shopping`); unknown tags fall back
  to keyword detection; "jewellery" in merchant/offer text → `shopping`
- [ ] AC5: Amex — for each listing card with a detail URL, the scraper fetches the detail page
  and sets `description` from `#nav-home .offerdetail-text`; failure falls back to the current
  card conditions text
- [ ] AC6: Amex — the detail URL is fetched once even when the card appears on several category
  pages; the general T&Cs tab is not included
- [ ] AC7: The detail fetch helper runs at most N requests concurrently, applies a per-page
  timeout, and stops fetching the rest after K consecutive failures
- [ ] AC8: `parseDateRange` reads split day ranges / day lists sharing a month
  ("3 to 6 and 28 to 31 December") as first day → last day, with the usual missing-year rules
- [ ] AC9: `normalizeOfferDates` sets `applicableDates` to the exact days of a split range
  (clipped to `[validFrom, validUntil]`) when there is no weekday rule; a weekday rule still wins
- [ ] AC10: A single plain range ("1st – 31st October") does not produce `applicableDates`

## Test Cases

| Test | Type | AC |
|------|------|----|
| NTB card + detail page → description from `.description-block`, title from card | unit (`crawler/scrapers/ntb.test.ts`) | AC1 |
| NTB detail fetch throws / is blocked / lacks block → card offer with headline + validity | unit (`ntb.test.ts`) | AC2 |
| NTB listing via proxy → proxy called once, no detail fetches | unit (`ntb.test.ts`) | AC3 |
| NTB Jewellery tag → shopping; unknown tag + "jewellery" text → shopping | unit (`ntb.test.ts`) | AC4 |
| Amex detail page → description from `#nav-home .offerdetail-text` without T&Cs | unit (`crawler/scrapers/amex.test.ts`) | AC5, AC6 |
| Amex detail fetch fails → conditions-text fallback | unit (`amex.test.ts`) | AC5 |
| Amex same detail URL on two category pages → fetched once | unit (`amex.test.ts`) | AC6 |
| Amex "..." placeholder not used as description | unit (`amex.test.ts`) | AC5 |
| helper concurrency cap, timeout, consecutive-failure stop, invalid-page predicate | unit (`crawler/utils/detailPages.test.ts`) | AC7 |
| `innerHtmlOfDiv` balanced extraction | unit (`crawler/utils/htmlBlock.test.ts`) | AC1, AC5 |
| split ranges / day lists / ordinal suffixes / year rollover | unit (`crawler/utils/parseDateRange.test.ts`) | AC8 |
| split range → applicableDates; weekday rule wins; plain range → none | unit (`crawler/utils/normalizeOfferDates.test.ts`) | AC9, AC10 |

## Edge Cases
- Detail page returns the site's error/block page → treat as failure, keep card offer
- Detail text longer than 2000 chars → `truncateDescription` (spec 083)
- Split range days outside `[validFrom, validUntil]` (e.g. card says "till 20 December") are dropped;
  no days left → no `applicableDates`
- Site starts rejecting requests mid-crawl → stop after 10 consecutive failures, keep the rest card-only

## Documentation Impact
- CLAUDE.md Architecture: add `crawler/utils/detailPages.ts` and `crawler/utils/htmlBlock.ts`

## Notes
- GitHub issue: none (raised directly in a Claude Code session, 2026-12-15)
- Supersedes spec 079's "Out of Scope: fetching each card's detail page" for the direct-fetch case
