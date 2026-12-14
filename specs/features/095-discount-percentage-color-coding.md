# Feature: Discount Percentage Colour Coding (095)

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [x] Done

## Purpose
Let users gauge the relative size of a discount at a glance by colour-coding the
percentage number rendered by `DiscountDisplay`, instead of always rendering it in
a single uniform colour. Builds on spec 022 (which introduced `DiscountDisplay`
and explicitly scoped colour-coding out at the time).

## User Story
As a user scanning offer cards, I want bigger percentage discounts to visually
stand out from smaller ones so that I can spot the best deals without reading
every card's number carefully.

## Scope

### In Scope
- Tiered text colour for the numeric percentage rendered by `DiscountDisplay`,
  based on the parsed percentage value (0–100)
- Applies to both `percentage` and `cashback` offer types (the only types with a
  numeric percentage in their label, per `getBadgeLabel`)
- Four tiers: `< 15%`, `15–29%`, `30–49%`, `>= 50%` — each a distinct colour, each
  more vivid/"attention-grabbing" than the last
- Dark-mode variants for every tier colour
- Exported, independently-testable helper (`getDiscountColorClass`) so the tier
  boundaries are covered without needing to render the component

### Out of Scope
- Colour-coding the offer-type `Badge` overlay (still out of scope per spec 022)
- Colour-coding non-percentage offer types (`bogo`, `installment`, `fixed_amount`,
  `points`, `free_item`, `other`) — these have no percentage to tier
- Making the tier thresholds user-configurable or sort/filter by tier (see #228,
  sorting by discount percentage, for a related but separate feature)
- Changing the font size/weight/layout established by spec 022

## Data Contract
No schema change. Reuses `OfferSchema.discountPercentage` (already present) —
see `specs/data/offer.schema.ts`. `DiscountDisplay` continues to receive only the
rendered `label: string` (e.g. `"45% OFF"`); the percentage value is parsed from
the label by the existing `splitLabel` regex, not passed as a new prop.

## API Contract
None — purely a presentational change, no new/changed endpoints.

## Technical Approach
- `src/components/cards/DiscountDisplay.tsx`:
  - Add `export const DISCOUNT_COLOR_TIERS` (ordered, ascending) and
    `export function getDiscountColorClass(value: number): string`, mapping a
    parsed percentage to one of 4 Tailwind colour classes (with `dark:` variant):
    - `< 15` → `text-muted-foreground` (unchanged — matches the existing neutral
      tone for a modest discount)
    - `15–29` → `text-sky-600 dark:text-sky-400`
    - `30–49` → `text-amber-600 dark:text-amber-400`
    - `>= 50` → `text-emerald-600 dark:text-emerald-400`
  - In the `parts` (percentage-matched) render branch, replace the hard-coded
    `text-primary` class on the number `<span>` with
    `getDiscountColorClass(Number(parts.num))`.
  - The non-percentage fallback branch (whole label, no split) is untouched —
    still `text-primary`, since there is no percentage value to tier.
- No change to `getBadgeLabel`, `OFFER_TYPE_BADGE_LABEL`, or any card variant
  (`OfferCardCompact`/`OfferCardDefault`/`OfferCardExpanded`) — all three already
  render through the shared `DiscountDisplay`, so the colour tiering applies
  everywhere automatically.
- New colocated test file `src/components/cards/DiscountDisplay.test.tsx` (none
  existed before this change) covering the split/no-split behaviour from spec 022
  plus the new tiering.

## Acceptance Criteria
- [x] AC1: A percentage `< 15` renders the number in `text-muted-foreground`
- [x] AC2: A percentage in `15–29` renders in `text-sky-600` (`dark:text-sky-400`)
- [x] AC3: A percentage in `30–49` renders in `text-amber-600` (`dark:text-amber-400`)
- [x] AC4: A percentage `>= 50` renders in `text-emerald-600` (`dark:text-emerald-400`)
- [x] AC5: The boundary values 15, 30, and 50 fall into the higher tier (inclusive lower bound)
- [x] AC6: A non-percentage label (e.g. `"BUY 1 GET 1"`) still renders unsplit in `text-primary` — unaffected
- [x] AC7: A decimal percentage (e.g. `"12.5%"`) is tiered by its numeric value, not left unhandled
- [x] AC8: The tiering is visible identically across `compact`, `default`, and `expanded` card sizes (single shared component)

## Test Cases

| Test | Type | AC |
|------|------|----|
| 10% → text-muted-foreground | component | AC1 |
| 14% → text-muted-foreground (just under boundary) | component | AC1, AC5 |
| 15% → text-sky-600 dark:text-sky-400 (boundary, inclusive) | component | AC2, AC5 |
| 25% → text-sky-600 dark:text-sky-400 | component | AC2 |
| 30% → text-amber-600 dark:text-amber-400 (boundary) | component | AC3, AC5 |
| 45% → text-amber-600 dark:text-amber-400 | component | AC3 |
| 50% → text-emerald-600 dark:text-emerald-400 (boundary) | component | AC4, AC5 |
| 90% → text-emerald-600 dark:text-emerald-400 | component | AC4 |
| 12.5% → text-muted-foreground (decimal handling) | component | AC7 |
| "BUY 1 GET 1" renders unsplit in text-primary | component | AC6 |
| getDiscountColorClass returns correct class for each tier boundary (unit) | unit | AC1–AC5 |
| OfferCard renders offer-discount for all 3 sizes with a tiered colour class present | component | AC8 |

## Edge Cases
- `discountPercentage` of exactly `0` for a `percentage`-typed offer is already
  redirected to the `"INSTALLMENT"` label by `getBadgeLabel` (spec 085/legacy
  handling) before it ever reaches `DiscountDisplay`, so `0%` is never tiered as a
  discount — no change needed here.
- Negative or `> 100` values are not expected from `OfferSchema` (bounded 0–100)
  and are not specially guarded here — they fall into whichever tier their raw
  numeric value satisfies, same as any other number comparison.

## Documentation Impact
None — internal presentational detail, not referenced by README or other specs
beyond the existing `DiscountDisplay` cross-reference in spec 022.

## Notes
- Builds on spec 022's `DiscountDisplay`/`getBadgeLabel` split; spec 022
  explicitly listed "Colour-coded badges per offer type" as out of scope — this
  spec deliberately keeps that distinction (badge stays uncoloured; only the
  typographic `DiscountDisplay` number gets tiered).
