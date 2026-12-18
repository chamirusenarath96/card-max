# Feature: Amex Scraper — Junk Offer, Missing Categories, Detail Pages (102)

**GitHub Issue**: #254

## Status
- [x] Spec drafted
- [x] Spec reviewed (requested directly by the owner)
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
The American Express (NTB) scraper (`crawler/scrapers/amex.ts`, spec 010) has three problems:

- It saves a junk offer named `'+entry.title+'`.
- It never visits four of the site's flat offer categories.
- It keeps only the listing card's text. The listing ends in "…", while the offer page has the real
  terms: tiered discounts, valid days, blackout dates, caps and special conditions.

This spec fixes all three for the flat categories. It also fills in the Amex finding that spec 083
(AC13) asked for.

## Scope

### In Scope
- **Junk offer:** remove `<script>`, `<style>` and `<template>` blocks and HTML comments from listing
  HTML before parsing. Reject a heading that looks like template code (contains `'+`, `+'`, `entry.`
  or `{{`).
- **Card parsing scoped to each card:** read every field (heading, discount, validity, link,
  conditions) from inside the card's own `<a class="alloffer-box-inner">…</a>`, instead of a fixed
  ±1500-character window around the heading that could reach a neighbouring card. Accept detail links
  with or without the `/en/` segment: KFC, Coffee on Us, Clerk 2 CEO and Vision Care link to
  `/offers/<category>/<slug>`. Before this fix those cards fell back to the category URL as their
  `sourceUrl`, and the dedupe kept only the first of them. The site's "..." placeholder no longer
  counts as conditions text.
- **Categories:** add `jewellery-offers` (shopping), `education-offers` (other),
  `corporate-card-offers` (other) and `automobile` (other) to `CATEGORY_URLS`. `detectCategory()`
  still overrides by keyword.
- **Detail pages:** fetch each unique `detailUrl` and take two parts of the page:
  - **Offer details:** the `#nav-home .offerdetail-text` block.
  - **Special terms:** the first section of `#nav-profile .offerdetail-text`, up to the "General
    Terms & Conditions" heading. The general terms are boilerplate repeated on every offer, so they
    are dropped.

  Convert both with `htmlToStructuredText()`, join them, and cap the result with
  `truncateDescription()` (2000). This text becomes `description`.
- **Detail fetching:** concurrency 3, 800 ms between requests per worker (spec 083's starting values),
  through the existing `pLimit` and `fetchHtmlSessioned` with the same cookie jar. Capped at
  `AMEX_DETAIL_MAX_PAGES` = 400.
- **Detail fallback:** if a detail page fails, is blocked, shows the site's error page or has no
  `offerdetail-text`, the offer keeps the listing-card description (spec 041 behaviour). The offer is
  never dropped.
- **Missing listing dates:** when the listing card has no validity line, run the same date parser on
  the detail text.

### Out of Scope (follow-ups)
- **Regional offers** (`/en/offers/regional-offers`): 58 city pages, each with several merchants as
  free text, some with pasted third-party markup. They need a dedicated multi-offer parser. Done in spec 103 (`103-amex-regional-offers.md`).
- **Global offers:** 10 country pages that only link to an external site. There is nothing to scrape.
- **Telecommunications:** the page currently has no offers.
- **Real merchant from the detail page:** the detail page names it ("…at Kebabs & Kurries - ITC
  Ratnadipa with your…") where the listing heading is often the offer name ("Companion dines for
  free"). Changing `merchant` would insert a new row under the current upsert key (bank + merchant
  + title), and the old row would stay active because `expireStaleOffers` matches on title. This
  needs a migration, so it is left for later. The detail text containing the merchant is already in
  `description`, where search and embeddings see it.

## Data Contract
References: `specs/data/offer.schema.ts`, `ScrapedOfferSchema`. No schema change. The fields affected
are `description` (now detail text), `validFrom` / `validUntil` (detail fallback), and `category` (new
category pages).

## API Contract
No change.

## UI Behaviour
Amex offers show their full offer terms on the detail page and in search results. The junk
`'+entry.title+'` card disappears from listings after the next crawl, because `expireStaleOffers`
expires it once it is no longer scraped. Around 39 more Amex offers appear.

## Acceptance Criteria
- [x] AC1: A listing page whose `<script>` contains an `alloffer-heading` template yields no offer
  for it. A heading that looks like template code is rejected even outside a script.
- [x] AC2: `scrape()` requests the four added category URLs and assigns their default categories.
- [x] AC3: When the detail page has `offerdetail-text`, `description` holds the offer-details text
  and the special terms. It excludes "General Terms & Conditions" and is ≤ 2000 characters.
- [x] AC4: When the detail fetch throws, is blocked, shows an error page or lacks
  `offerdetail-text`, the offer is still returned with the listing description.
- [x] AC5: Detail pages are fetched once per unique `detailUrl`, with concurrency ≤ 3 and at most
  `AMEX_DETAIL_MAX_PAGES`. Offers past the cap keep the listing description.
- [x] AC6: When the listing card has no validity text, dates are parsed from the detail text.
- [x] AC7: `title` and `merchant` are unchanged from the listing heading, so upsert identity is
  stable.
- [x] AC8: Each card's fields come from its own anchor, and cards linking to `/offers/…` (no `/en/`)
  keep their own `sourceUrl`. On the 15 captured category pages, the parsed unique offers equal the
  real cards (289 unique offers, against 238 live before this fix).

## Test Cases
| Test | Type | AC |
|------|------|----|
| script-template heading ignored; template-looking heading rejected | unit (`amex.test.ts`) | AC1 |
| new category URLs requested with default categories | unit | AC2 |
| detail fixture (real markup) → description has offer details + special terms, no general T&Cs | unit | AC3 |
| detail fetch error / block page / missing block → listing description kept | unit | AC4 |
| each detail URL fetched once; cap respected | unit | AC5 |
| dates from detail text when the listing has none | unit | AC6 |
| title/merchant equal the listing heading | unit | AC7 |
| fields read from the card's own anchor; `/offers/…` links kept as separate offers | unit | AC8 |

## Edge Cases
- **The same offer listed in several categories:** deduplicated by `sourceUrl` before detail
  fetching, so its page is fetched once.
- **A card with no `detailUrl`** (`sourceUrl` falls back to the category page): no detail fetch.
- **A detail page larger than 2000 characters:** `truncateDescription()` cuts it at a line, sentence or
  word boundary.
- **Incapsula block on a detail page:** treated as a failure; the listing description is kept.

## Documentation Impact
- CLAUDE.md: no change (the scraper path is already listed).
- `specs/features/083-full-offer-details.md` → Notes: Amex finding filled in (AC13).

## Notes
- Live markup checked 2026-12-19. The category pages contain every card; the "load more" AJAX
  template is unused (no `#offerLoadMore` button is rendered). Unique offers per page: dining 73,
  clothing 50, homecare 34, lodging 29, installment 22, wellness 12, healthcare 8, online 8,
  travel 4, special 4, supermarket 2. New pages: corporate card 18, jewellery 8, automobile 7,
  education 6.
- Detail pages add roughly 250 requests per crawl, about 1–2 minutes at concurrency 3.
- Changed descriptions change the embedding input hash, so `embed.yml` re-embeds these offers once
  (about 250 offers, a fraction of a cent).
