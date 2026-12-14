# Feature: Mini calendar of valid dates on offer detail (099)

**GitHub Issue**: #230

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
The offer detail page (`/offers/[id]`) describes validity in text only ("valid from X to Y",
weekday rules). Users can't easily see whether a given day qualifies. A small read-only calendar
that highlights the exact days the offer can be used makes this obvious at a glance.

## Scope

### In Scope
- A new `OfferValidityCalendar` component (`src/components/offers/OfferValidityCalendar.tsx`)
  built on the installed shadcn `calendar` (react-day-picker). It is rendered inside
  `OfferDetailView` next to the existing `offer-detail-validity` text.
- Choosing which days to highlight, in priority order:
  1. `applicableDates` (resolved ISO `YYYY-MM-DD` strings; spec 084 /
     `crawler/utils/resolveApplicableDates.ts`). If present and non-empty, highlight exactly
     those days.
  2. Otherwise, if `applicableWeekdays` is present, highlight the days in
     `[validFrom, validUntil]` whose weekday is in that list.
  3. Otherwise, highlight every day in `[validFrom, validUntil]` (inclusive).
- The calendar opens on the month of the first highlighted day that is today or later. If every
  highlighted day is in the past, it opens on the month of the last highlighted day. Month
  navigation is limited to the months that contain highlighted days.
- Today is marked separately from the highlighted days.
- A short legend or caption, e.g. "Highlighted days: offer valid".
- Dates are handled as UTC calendar days, matching how `validFrom`/`validUntil` are stored at UTC
  midnight, so no off-by-one shift appears in Sri Lanka time (UTC+5:30).

### Out of Scope
- The date-resolution logic itself (spec 084; the off-by-one fix is already shipped, #231).
- Making the calendar interactive (picking a date to filter offers, adding to a device calendar).
- Showing the calendar on offer cards in the grid.

## Data Contract
References: `specs/data/offer.schema.ts`, the `OfferSchema` fields `applicableDates`
(`string[]`, `YYYY-MM-DD`, optional), `applicableWeekdays` (`number[]`, 0 = Sunday … 6 = Saturday,
optional), `validFrom`, `validUntil`, `validFromInferred` and `validUntilInferred`. No schema
changes.

## API Contract

### Endpoints
```
GET /api/offers/{id}
```
No change. The detail page already loads the full offer server-side. See `specs/api/openapi.yaml`.

## UI Behaviour
On `/offers/[id]`, under the validity text, a compact one-month calendar
(`data-testid="offer-validity-calendar"`) shows the valid days with a primary-tinted background
(semantic tokens only, e.g. `bg-primary text-primary-foreground`). Days outside validity look
normal or muted. When the date range was inferred (`validUntilInferred` is true), the caption says
that the end date is estimated. On narrow screens the calendar stacks under the text. If the offer
has no usable dates, the calendar is not rendered at all.

## Acceptance Criteria
- [ ] AC1: When `applicableDates` is non-empty, exactly those days are highlighted. Days in the `validFrom`/`validUntil` range but not in the list are not highlighted.
- [ ] AC2: With no `applicableDates` but with `applicableWeekdays`, only matching weekdays in `[validFrom, validUntil]` are highlighted.
- [ ] AC3: With neither, every day from `validFrom` through `validUntil` (inclusive) is highlighted.
- [ ] AC4: Highlighted days match the stored UTC date. Test this with the test timezone set to `Asia/Colombo`: a `validFrom` of `2026-12-01T00:00:00Z` highlights 1 December, not 30 November.
- [ ] AC5: The initial month is the month of the next highlighted day from today, or the last highlighted month if all are past.
- [ ] AC6: Today has a separate marker (`aria-current="date"` or a distinct style) from highlighted days.
- [ ] AC7: When `validUntilInferred` is true, the caption `offer-validity-calendar-caption` says the end date is estimated.
- [ ] AC8: When the offer has invalid or missing dates (e.g. `validUntil` < `validFrom`), the calendar is not rendered and the page does not crash.
- [ ] AC9: The calendar is read-only. Clicking a day changes no URL or state.

## Test Cases

| Test | Type | AC |
|------|------|----|
| `getHighlightedDays(offer)` returns `applicableDates` when present | unit (`src/components/offers/offerValidityDays.test.ts`) | AC1 |
| weekday fallback within range | unit | AC2 |
| full-range fallback, inclusive end | unit | AC3 |
| UTC-midnight dates under `TZ=Asia/Colombo` map to the correct calendar day | unit | AC4 |
| initial month selection (future / all past) | unit | AC5 |
| invalid range returns empty → component renders nothing | unit + component | AC8 |
| renders `offer-validity-calendar` with highlighted days for an `applicableDates` offer | component (`OfferValidityCalendar.test.tsx`) | AC1 |
| today marker present and distinct | component | AC6 |
| inferred caption shown when `validUntilInferred` | component (`offer-validity-calendar-caption`) | AC7 |
| clicking a day does not call router / change state | component | AC9 |
| `OfferDetailView` includes the calendar for an offer with dates | component (`OfferDetailView.test.tsx`) | AC1 |
| detail page shows `offer-validity-calendar` or `offer-not-found` (resilient SSR pattern) | e2e (`e2e/offer-detail.spec.ts`) | AC1 |
| real offer document with `applicableDates` renders matching highlights | integration (mock-based approximation, `// TODO: integration test needs real DB`) | AC1 |

## Edge Cases
- A very long range (e.g. 12 months): the calendar still shows one month at a time with
  navigation between highlighted months only. No performance issue for ranges up to about 400
  days.
- `applicableDates` holds dates outside `[validFrom, validUntil]`: show them anyway, because spec
  084 says resolved dates are authoritative. Log nothing in the UI.
- Expired offer: the calendar opens on the last valid month, and the highlighted days look past or
  muted.
- Dark mode: semantic tokens only, no hard-coded colours.

## Documentation Impact
None.

## Notes
- `react-day-picker` `modifiers` (e.g. `{ valid: Date[] }`) with `modifiersClassNames` is the
  expected approach. Build `Date` objects from the `YYYY-MM-DD` parts as local dates, which are
  then displayed as calendar days, to avoid timezone drift.
- Keep the day computation in a pure helper (`offerValidityDays.ts`) so it can be unit-tested
  without rendering.
