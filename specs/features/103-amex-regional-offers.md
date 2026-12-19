# Feature: Amex Regional Offers (103)

**Builds on**: spec 102 (`specs/features/102-amex-junk-offer-categories-detail-pages.md`), which left
regional offers out of scope.

## Status
- [x] Spec drafted
- [x] Spec reviewed (requested directly by the owner)
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
`https://www.americanexpress.lk/en/offers/regional-offers` lists 58 city tiles (Anuradhapura,
Kandy, Kurunegala, …). Each city page holds several local merchants' offers as free text, about 230
merchants in total. The Amex scraper skips them, so none of these offers reach card-max.

## Page shape (captured 2026-12-19)
- **Index:** the same `.alloffer-box > a.alloffer-box-inner` tiles as a flat category page. Each tile
  links to `/en/offers/regional-offers/<city-slug>` (the slug does not always end in `-offers`,
  e.g. `badulla-regional`, `bandaragama`, `trincomalee`).
- **City page:** the `#nav-home .offerdetail-text` block reads, as text:

  ```
  Special Savings at Avissawella with your Nations Trust Bank American Express Credit Card   ← page heading
  CAFE PLUS                                                                                  ← bold merchant
  Enjoy 10% savings with your Nations Trust Bank American Express Credit Card                ← offer line
  Valid at physical merchant outlets only                                                    ← condition(s)
  Valid from 15th November to 31st December 2026                                             ← validity
  RASHMI DRESS POINT
  …
  ```

  Merchants are `<p><strong>NAME</strong></p>`. Some pages contain pasted third-party markup (deep
  nested `<div>`s with hashed classes), so the div structure cannot be relied on.
- **Irregularities seen in the capture:**
  - the page heading is sometimes bold and sometimes not ("Special Savings at …" / "Enjoy special
    savings at …");
  - one merchant name is not bold (`CENTAURIA WILD`, Embilipitiya);
  - one merchant has bold sub-offers (`Offer 1: 20% savings`, `Offer 2: 15% savings`);
  - empty bold paragraphs (`<strong> </strong>`);
  - date ranges with the first month omitted ("Valid from 20th to 31st December 2026") or a space
    before the ordinal ("19 th to 21 st December 2026").

## Scope

### In Scope
- **Fetch:** after the flat categories, fetch the regional index, read city URLs with
  `parseOfferCards()` (keep only `…/offers/regional-offers/<slug>` links), then fetch each city page
  with the spec 102 detail-fetch pattern: `pLimit`, concurrency `AMEX_DETAIL_CONCURRENCY` (3),
  `AMEX_DETAIL_DELAY_MS` (800 ms), the same cookie jar. Capped at `AMEX_REGIONAL_MAX_PAGES` = 100.
- **Parse** (`parseRegionalPage(html)`): take the `#nav-home .offerdetail-text` block, mark each
  `<strong>` run, convert with `htmlToStructuredText()`, then walk the lines:
  - a line matching "savings at … with your Nations Trust" is the page heading — skipped;
  - a **bold** line starts a new merchant, unless it is empty or reads like an offer (contains a `%`,
    "savings", or starts with "Offer N") — then it is a body line;
  - a **non-bold** line also starts a new merchant when the next line starts with "Enjoy", it does not
    itself start with "Enjoy" / "Valid" / "•", it is ≤ 80 characters, and the current merchant is empty
    or already has a "Valid from/till" line;
  - every other line is a body line of the current merchant;
  - a merchant with no body lines is dropped.
- **Emit** one offer per merchant:
  - `bank: "amex_ntb"`, `merchant` = `title` = the merchant name;
  - discount = `parseDiscount()` on the offer line (first body line that starts with "Enjoy", contains
    a `%` or starts with "Offer N"; else the first body line);
  - dates = the scraper's `extractDates()` on the body text;
  - `description` = the merchant's body lines joined with `\n`, capped by `truncateDescription()`;
  - `category` = `detectCategory(merchant, body)`, default `"other"`;
  - `sourceUrl` = city page URL + `#<merchant-slug>` (lower-case, non-alphanumerics → `-`).
- **`extractDates()`** also accepts (flat-category cards included):
  - a range with the first month (and year) omitted, and a space before the ordinal suffix;
  - a weekday rule before the range ("Valid on Mondays and Wednesdays from 16th November to 30th
    December 2026");
  - a day list ("Valid on 9th, 16th and 22nd December 2026", "Valid on 16th November and 14th December
    2026") → first and last listed day; the exact days stay in the description. A list with any other
    word ("except", "weekends") is ignored.

  On the 2026-12-19 capture this dates 226 of 227 merchants; the last ("Valid from 15th to 20th November
  and 20th December to 31st December 2026") is left to `normalizeOfferDates` (spec 084).
- **Upsert-key safety:** the DB upserts on bank + merchant + title (title = merchant here), so a
  regional merchant whose name (case-insensitive) already came from a flat category or an earlier city
  page is skipped and logged, never emitted twice.
- **Failures:** a failed, blocked or error city page is skipped with a warning; a failed index means no
  regional offers. Flat-category offers are unaffected either way.

### Out of Scope
- Splitting a merchant's sub-offers (`Offer 1` / `Offer 2`) into separate offers — they stay as one
  offer whose description lists both.
- A `location`/city field on the offer — the schema has none; the city stays in `sourceUrl`.
- Global offers (external site).

## Acceptance Criteria
- [ ] AC1: The regional index is fetched and every `/offers/regional-offers/<slug>` tile becomes one city
      page fetch; other links on the index are ignored.
- [ ] AC2: City pages are fetched through `pLimit` with concurrency 3 and 800 ms delay, at most
      `AMEX_REGIONAL_MAX_PAGES`.
- [ ] AC3: A city page yields one offer per merchant: bold merchant names split the text; the page
      heading, empty bold runs and bold "Offer N: x% savings" lines never become merchants.
- [ ] AC4: Pasted third-party markup (nested hashed-class divs) does not affect the result
      (Anuradhapura capture → `HOTEL RANDIYA ANURADHAPURA PVT LTD` and `TN SUPER`).
- [ ] AC5: An un-bolded merchant name directly before an "Enjoy" line still starts a new merchant
      (Embilipitiya capture → `CENTAURIA WILD`).
- [ ] AC6: Each offer has `merchant` = `title` = name, discount from the offer line (e.g. 10 %
      `percentage`), dates from the validity line, description = its own lines only, category from
      `detectCategory` or `"other"`, `sourceUrl` = city URL + `#slug`.
- [ ] AC7: `extractDates` parses "Valid from 20th to 31st December 2026", "Valid from 19 th to 21 st
      December 2026", a weekday rule before "from … to …", and a "Valid on <day list> <Month> <Year>" list.
- [ ] AC8: A regional merchant whose name already exists from a flat category or earlier city is skipped.
- [ ] AC9: A failing city page or index never drops flat-category offers and never throws.

## Test Cases
| # | Type | Description | AC |
|---|------|-------------|----|
| 1 | unit | `parseRegionalPage` on the real Avissawella capture → 4 merchants with offer/conditions/validity lines | AC3, AC6 |
| 2 | unit | `parseRegionalPage` on the real Anuradhapura capture (pasted Copilot markup) → 2 merchants | AC4 |
| 3 | unit | `parseRegionalPage` on the real Embilipitiya capture → includes un-bolded `CENTAURIA WILD` | AC5 |
| 4 | unit | bold "Offer 1/Offer 2" lines stay in the merchant's body; empty bold ignored | AC3 |
| 5 | unit | `scrape()` with mocked index + city page → offers with key fields, `#slug` sourceUrl | AC1, AC6 |
| 6 | unit | city pages go through `pLimit` with concurrency 3; non-regional index links not fetched | AC1, AC2 |
| 7 | unit | regional merchant equal to a flat-category merchant is skipped | AC8 |
| 8 | unit | city page fetch rejects / index error page → flat offers still returned | AC9 |
| 9 | unit | first-month-omitted, spaced-ordinal, weekday-prefixed and day-list dates parse; "except" list ignored | AC7 |

## Fixtures
Trimmed real captures in `crawler/scrapers/__fixtures__/amex/`:
`regional-index.html` (three tiles), `regional-avissawella.html`, `regional-anuradhapura.html`,
`regional-embilipitiya.html` (each trimmed to the `#nav-home` / `#nav-profile` panes).
