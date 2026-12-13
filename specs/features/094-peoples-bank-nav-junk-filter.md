# Feature: People's Bank nav-menu junk offer filtering (094)

**GitHub Issue**: #232

## Status
- [x] Spec drafted
- [x] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [x] Done

## Purpose
The People's Bank scraper's last-resort heading-based fallback was ingesting the
bank's own site-navigation/corporate-section menu items (e.g. "Treasury
Information", "Foreign Exchange", "Cards") as fake offers whenever a category
page lacked real offer-card markup. Users saw these junk entries mixed into the
real offer grid in production. This feature removes that false-positive source
and cleans up the already-stored junk documents.

## Scope

### In Scope
- Stripping `<header>`/`<nav>`/`<footer>` site-chrome from the HTML before any
  parsing in `crawler/scrapers/peoples_bank.ts`
- An explicit denylist (`KNOWN_NAV_HEADINGS`) of known People's Bank corporate
  section names, checked case-insensitively in the heading fallback
  (`parseViaHeadings`)
- A generic "must carry an offer signal" requirement (discount, validity date,
  or a description distinct from the title) so unlisted/future nav headings are
  also dropped, not just the ones in the denylist
- A one-off migration (`scripts/migrate-remove-peoples-bank-nav-junk.ts`) to
  delete the already-stored junk documents from production MongoDB

### Out of Scope
- Other banks' scrapers (this fallback pattern is specific to
  `peoples_bank.ts`; no other scraper has an unscoped heading-based fallback)
- The separate People's Bank scraper slowness/partial-category-failure issue
  (#225) — unrelated root cause (timeouts/stalls, not junk data)

## Data Contract
References: `specs/data/offer.schema.ts` — no schema changes; this only affects
what `crawler/scrapers/peoples_bank.ts` chooses to emit, and what the migration
deletes from existing `Offer` documents.

## API Contract
No API changes.

## UI Behaviour
No UI changes — the fix is purely in data quality. Users will simply stop
seeing non-offer entries (bank corporate sections) mixed into the People's Bank
offer grid.

## Acceptance Criteria
- [x] AC1: `preprocessHtml` strips `<header>`, `<nav>`, and `<footer>` elements
      before any of the three parse strategies run
- [x] AC2: `parseViaHeadings` skips any heading whose trimmed, lowercased text
      exactly matches an entry in `KNOWN_NAV_HEADINGS`
- [x] AC3: `parseViaHeadings` skips any heading with no discount, no resolved
      validity date, and no description distinct from the title — even when
      not in the denylist
- [x] AC4: A genuine offer heading is still parsed correctly when it appears on
      the same page as nav-menu headings
- [x] AC5: `scripts/migrate-remove-peoples-bank-nav-junk.ts` deletes only
      `peoples_bank` documents whose `merchant` exactly (case-insensitively)
      matches a `KNOWN_NAV_HEADINGS` entry, and is a no-op (idempotent) once
      none remain

## Test Cases

| Test | Type | AC |
|------|------|----|
| returns zero offers when the page has only nav/menu headings | unit | AC1, AC2 |
| does not produce offers for any known nav-section name | unit | AC2 |
| still surfaces a real offer when nav headings appear on the same page | unit | AC4 |
| drops an unlisted heading with no offer signal | unit | AC3 |
| deletes peoples_bank offers whose merchant matches a known nav heading | unit | AC5 |
| is a no-op when 0 documents match (idempotency) | unit | AC5 |

## Edge Cases
- A real merchant whose name happens to collide exactly with a denylist entry
  (e.g. a hypothetical merchant literally named "Cards") would be incorrectly
  filtered — accepted risk given the denylist entries are generic bank-service
  terms very unlikely to be used as a standalone merchant brand name
- A real offer heading with absolutely no description, discount, or date text
  (AC3's generic filter) would also be dropped — but per existing scraper
  behavior, such a heading was already not a useful/actionable offer

## Documentation Impact
None — no architecture, API, or schema changes.
