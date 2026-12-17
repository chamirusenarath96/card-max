# Feature: People's Bank filter not applying on desktop (096)

**GitHub Issue**: #227

## Status
- [x] Spec drafted
- [x] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [x] Done

## Purpose
A user reported that, at a desktop-width viewport, selecting the "People's Bank" option in the
bank filter has no effect (or shows the wrong offers). This is a bug fix: selecting a bank filter
must narrow the offer grid to that bank, on every viewport. The fix must find the root cause and
add a regression test so it stays fixed.

## Scope

### In Scope
- Reproduce the bug at desktop width (≥ 1024px) and at mobile width (375px) to confirm whether it
  is desktop-only.
- Find the root cause and write it in the **Notes** section of this spec when implementing. Likely
  places to look:
  - **Filter state**: `FilterDrawer` (`src/components/filters/FilterDrawer.tsx`) keeps
    `pendingBanks` and writes `bank=<enum>` into the URL on apply. Check that the
    `bank-filter-peoples_bank` button toggles state and that "Apply" sends `bank=peoples_bank`.
  - **Value mismatch**: the enum value is `peoples_bank` (`BankSchema` / `BANK_METADATA` in
    `specs/data/offer.schema.ts`) and the scraper writes `bank: "peoples_bank"`. Check for a
    display-label vs enum mismatch, such as the apostrophe in "People's Bank" ending up in the
    URL or a preset.
  - **Responsive layout**: a desktop-only overlay, popover, or second render of the filter that
    stops the click registering or applies stale state.
  - **Query/API**: `GET /api/offers?bank=peoples_bank` and the server-side query building in
    `src/app/page.tsx` must give only `peoples_bank` offers.
- Fix the root cause. If the same cause breaks other bank filters, fix those in the same change.
- Add a Playwright regression test at desktop and mobile viewports.

### Out of Scope
- Changes to the People's Bank scraper or the data it scrapes (see specs 094 and #225).
- Redesigning the filter UI.

## Data Contract
References: `specs/data/offer.schema.ts` — `BankSchema` (`peoples_bank`), `BANK_METADATA`,
`OfferQuerySchema.bank`. No schema changes are expected.

## API Contract

### Endpoints
```
GET /api/offers?bank=peoples_bank
```
No contract change. See `specs/api/openapi.yaml`. The endpoint must return only offers with
`bank === "peoples_bank"` when given that filter.

## UI Behaviour
At any viewport width, the user opens the filters, taps "People's Bank" and applies. The URL then
has `bank=peoples_bank`, the People's Bank chip shows as selected (`aria-pressed="true"`), and the
offer grid shows only People's Bank offers, or the empty state if there are none. Removing the
filter brings back all banks.

## Acceptance Criteria
- [x] AC1: At a desktop viewport (1280×800), selecting `bank-filter-peoples_bank` and applying updates the URL to include `bank=peoples_bank`.
- [x] AC2: At a desktop viewport, after applying the People's Bank filter, every rendered offer card belongs to People's Bank. With mocked or seeded data that includes other banks, those offers are no longer shown.
- [x] AC3: The same behaviour (AC1 and AC2) holds at a mobile viewport (375×812).
- [x] AC4: Reopening the filter UI after applying shows `bank-filter-peoples_bank` with `aria-pressed="true"`.
- [x] AC5: Combining People's Bank with another bank (e.g. `hnb`) sends both values and shows offers from both banks only.
- [x] AC6: `GET /api/offers?bank=peoples_bank` builds a Mongo filter `{ bank: "peoples_bank" }` and rejects no valid enum value.
- [x] AC7: The root cause is written in this spec's Notes section, and the fix targets that cause, not a symptom (e.g. no special case just for People's Bank unless the cause is specific to it).

## Test Cases

| Test | Type | AC |
|------|------|----|
| clicking `bank-filter-peoples_bank` toggles `aria-pressed` and Apply pushes `bank=peoples_bank` | component (`FilterDrawer.test.tsx`) | AC1, AC4 |
| selecting People's Bank + HNB pushes both `bank` params | component | AC5 |
| API route builds `{ bank: "peoples_bank" }` filter for `?bank=peoples_bank` | unit (`src/app/api/offers/route.test.ts`) | AC6 |
| API route builds `$in` filter for `?bank=peoples_bank&bank=hnb` | unit | AC5, AC6 |
| desktop 1280×800: apply People's Bank filter → URL has `bank=peoples_bank`, chip pressed | e2e (`e2e/bank-filter.spec.ts`) | AC1, AC4 |
| desktop: grid shows only People's Bank cards (mocked offers / resilient SSR pattern) | e2e | AC2 |
| mobile 375×812: same flow as above | e2e | AC3 |
| real DB returns only `peoples_bank` docs for the filter | integration (mock-based approximation, `// TODO: integration test needs real DB`) | AC2 |

## Edge Cases
- No People's Bank offers in the DB: show the normal empty state, not an error.
- Bad bank value in the URL (e.g. `bank=peoples%27bank`): the API returns 400 as it does today, and the UI does not crash.
- Filter preset chips (`FilterPresetChips`) that include People's Bank must apply the same way as a manual selection.
- E2E runs in CI without a DB, so the e2e tests must follow the resilient SSR pattern in `CLAUDE.md`. Where the grid needs data, assert on URL and chip state, or mock `/api/offers`.

## Documentation Impact
None.

## Notes
### Root cause (found 2026-12-17)
The filter request itself was never broken. The drawer writes `bank=peoples_bank`, the
API builds `{ bank: "peoples_bank" }` and the grid narrows to People's Bank, at
1280×800 and at 375×812 alike. That was confirmed against a production build fed by
a mock offers API. Two defects made it look broken:

1. **Wrong heading (every viewport, deterministic).** `src/app/page.tsx` kept its own
   hard-coded `BANK_LABEL` map, which had drifted from `BANK_METADATA` and had no
   `peoples_bank` entry. Applying the People's Bank filter changed the big page
   heading to **"Bank Offers"**. Every other bank showed its name. On desktop the
   heading is the main feedback after Apply, because the hero pushes the grid below
   the fold, so the filter looked ignored. **Fix:** a new helper,
   `src/lib/offers/offerListHeading.ts`, derives the name from `BANK_METADATA` (the
   source of truth), so no bank can be missing. Unknown values fall back to "Filtered
   Offers". As a side effect, HNB and Amex headings now use their `BANK_METADATA`
   display names ("Hatton National Bank Offers", "American Express (NTB) Offers").
2. **Lost click right after expanding a section (intermittent).** The shadcn
   `AccordionContent` used `overflow: hidden`. While the Bank section is still
   expanding, a chip in a lower row is only partly revealed. Pressing it focuses it,
   and the browser scrolls the hidden-overflow box (which is still a scroll
   container) by ~16px to show the focused chip. The People's Bank chip then moves
   out from under the pointer before `pointerup`, so `pointerup` lands on the
   American Express chip and no `click` reaches either button. The chip ends up
   focused but not selected. Event logs captured in the e2e run showed this
   (`pointerdown bank-filter-peoples_bank` → `pointerup bank-filter-amex_ntb`). It
   failed about 3 times in 24 under parallel load. **Fix:**
   `src/components/ui/accordion.tsx` uses `overflow-clip`, which clips the same
   way but is not scrollable. After the fix there were 0 failures in 150 runs. This
   race needs a manually expanded section, which is the default flow on mobile,
   where sections start collapsed. On desktop the sections are already open when the
   drawer mounts and don't animate, so there it only happens after a collapse and
   re-expand. Nothing in the fix is specific to People's Bank. It is just the chip on
   the row edge that moves.

Also added `data-bank` to every offer-card variant so e2e can assert that each
rendered card belongs to the selected banks (AC2).
