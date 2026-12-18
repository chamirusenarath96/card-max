# Feature: Sort offers by discount percentage (097)

**GitHub Issue**: #228

## Status
- [x] Spec drafted
- [x] Spec reviewed (issue labelled `approved`)
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
Users looking for the biggest deals can't rank offers by size today. The only sorts are "Latest"
and "Expiring Soon". This feature adds a "Highest Discount" sort that orders offers by the numeric
`discountPercentage` field. That field is filled in for the `percentage` and `cashback` offer
types.

## Scope

### In Scope
- A new sort value `discountDesc` ("Highest Discount") next to `latest` and `expiringSoon`.
- Server-side ordering in `GET /api/offers` and in the home page's server-side query.
- Offers with no `discountPercentage` (`bogo`, `installment`, `fixed_amount`, `points`,
  `free_item`, `other`) sort **after** every offer that has one, never first and never as an
  error.
- Ties broken by `createdAt` descending, so pagination order stays the same between pages.
- Works with all existing filters (bank, category, offerType, date range, includeExpired, `q`).

### Out of Scope
- Changing how `discountPercentage` is classified (`crawler/utils/parseDiscount.ts`).
- An ascending ("lowest discount") sort.
- Treating `installment` 0% as a discount for ranking.

## Data Contract
References: `specs/data/offer.schema.ts`:
- `SortSchema`: extend from `["latest", "expiringSoon"]` to `["latest", "expiringSoon", "discountDesc"]`. This is the implementer's change, made as part of this feature.
- `OfferSchema.discountPercentage`: an optional number.
- `OfferQuerySchema.sort`: the default stays `"latest"`.

## API Contract

### Endpoints
```
GET /api/offers?sort=discountDesc
```
`specs/api/openapi.yaml` must add `discountDesc` to the `sort` query-parameter enum. Sort order is
`{ discountPercentage: -1, createdAt: -1 }`. MongoDB puts missing or null values last in a
descending sort, which gives the "no percentage last" rule. Keep a test for this so a future
change to the sort expression doesn't quietly break it. When `q` is present, Atlas Search score
still ranks first and the discount sort breaks ties, the same as the existing sorts.
`sort=bogus` → 400 (unchanged validation behaviour).

## UI Behaviour
The "Sort by" section of the filter drawer (`FilterDrawer.tsx`) shows a third button,
"Highest Discount" (`data-testid="sort-discountDesc"`). Selecting it and applying sets
`sort=discountDesc` in the URL. The grid then lists offers from largest to smallest
`discountPercentage`, followed by offers with no percentage. The active-filters indicator counts
a non-default sort, the same way it does for `expiringSoon`.

## Acceptance Criteria
- [x] AC1: `SortSchema` accepts `discountDesc`, and `OfferQuerySchema` parses `sort=discountDesc`.
- [x] AC2: `GET /api/offers?sort=discountDesc` returns offers ordered by `discountPercentage` descending, with ties broken by `createdAt` descending.
- [x] AC3: Offers without `discountPercentage` appear after all offers that have one.
- [x] AC4: `sort=discountDesc` works with `bank`, `category`, `offerType` and `q` filters. Results are filtered first, then sorted.
- [x] AC5: The filter drawer shows a `sort-discountDesc` button labelled "Highest Discount". Selecting it and applying pushes `sort=discountDesc` to the URL.
- [x] AC6: When the URL has `sort=discountDesc`, the drawer opens with that button selected, and the page counts it as an active filter.
- [x] AC7: `sort=invalidValue` still returns 400 from the API.
- [x] AC8: `specs/api/openapi.yaml` documents the new enum value.

## Test Cases

| Test | Type | AC |
|------|------|----|
| `SortSchema` / `OfferQuerySchema` accept `discountDesc`, reject unknown | unit (`specs/data` or schema test) | AC1, AC7 |
| API route passes `{ discountPercentage: -1, createdAt: -1 }` sort to the model for `sort=discountDesc` | unit (`src/app/api/offers/route.test.ts`) | AC2 |
| API route combines bank filter + discount sort | unit | AC4 |
| API route with `q` uses searchScore then discount tiebreak | unit | AC4 |
| API returns 400 for unknown sort | unit | AC7 |
| `sort-discountDesc` renders with label "Highest Discount" | component (`FilterDrawer.test.tsx`) | AC5 |
| clicking `sort-discountDesc` then Apply pushes `sort=discountDesc` | component | AC5 |
| `activeSort="discountDesc"` preselects the button | component | AC6 |
| user selects Highest Discount → URL has `sort=discountDesc`; mocked offers render in descending discount order | e2e (`e2e/sort-discount.spec.ts`) | AC5, AC2 |
| offers without discountPercentage come last against real Mongo | integration (mock-based approximation, `// TODO: integration test needs real DB`) | AC3 |

## Edge Cases
- Every offer in the result has no `discountPercentage`: order falls back to `createdAt` desc, with no error.
- Equal percentages: order by `createdAt` desc so paging stays stable.
- `discountPercentage` of 0 (e.g. an installment that was classified this way): sorts as 0, after all positive values and before missing ones.
- No results: the normal "No offers found" empty state.

## Documentation Impact
- `specs/api/openapi.yaml`: add `discountDesc` to the `sort` enum.
- `src/app/api/offers/route.ts` header doc comment: list the new sort value.

## Notes
- Spec 095 on the unmerged `feat/095-discount-percentage-color-coding` branch colour-codes
  discount sizes. It works alongside this spec but does not depend on it.
- Consider adding an index on `{ discountPercentage: -1, createdAt: -1 }` if query plans show
  in-memory sorts. Record the decision in the PR.
- **Implementation decisions (2026-12-18):**
  - The sort spec is `{ discountPercentage: -1, createdAt: -1, _id: -1 }`, built by
    `src/lib/offers/sortOrder.ts`. The trailing `_id` matches the existing sorts' deterministic
    tiebreaker, so pages stay stable.
  - Index `{ isExpired: 1, discountPercentage: -1, createdAt: -1, _id: -1 }` is added to the
    Mongoose model next to the other per-sort indexes. Query plans couldn't be checked (no DB in the
    implementer sandbox), but the default `{ isExpired: false }` listing would otherwise do an
    in-memory sort over every active offer.
  - With `q`, hybrid search (spec 087 Stage 4) fuses by RRF. The discount sort only breaks ties in
    the keyword leg, the same as `latest` / `expiringSoon`.
  - Sort buttons now carry `aria-pressed` so the selected state is exposed to assistive tech and
    tests.
