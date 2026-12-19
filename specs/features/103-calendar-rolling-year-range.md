# Feature: Date-range calendar rolling year range (103)

**GitHub Issue**: #249

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
The two date-range pickers that filter offers by `activeFrom` / `activeTo` cannot go past
December of the current year. On 2026-12-19 that means nobody can filter for offers that run
into 2027, and on 1 January every year the picker will again stop at 31 December. The fix makes
the navigable range relative to today so it never needs a yearly bump.

## Root cause (verified)
- `src/components/filters/DateFilter.tsx` (line ~99) and `src/components/filters/FilterDrawer.tsx`
  (line ~520) both render `<Calendar mode="range" numberOfMonths={2} captionLayout="dropdown" />`
  with no `startMonth` / `endMonth`.
- `src/components/ui/calendar.tsx` (shadcn wrapper) passes props straight to `DayPicker` and sets no
  navigation bounds either.
- The installed `react-day-picker` is **9.14.0** (`package-lock.json`). Its `getNavMonths()`
  (`dist/esm/helpers/getNavMonth.js`) defaults, when `captionLayout` is `"dropdown"` and no bounds
  are given, to `startMonth = startOfYear(today − 100 years)` and
  `endMonth = endOfYear(today)`. So the year `<select>` (`aria-label="Choose the Year"`) ends at the
  current year and the "Go to the Next Month" button is disabled once December is reached.

## Scope

### In Scope
- A shared, today-relative navigation range for the shadcn `Calendar` when used with a dropdown
  caption, applied to both offer date-range pickers (popover in `DateFilter`, accordion section in
  `FilterDrawer`).
- A small pure helper that computes the range from a given "today", so it is testable without
  faking the clock inside the component.
- Component tests for both pickers proving next year is selectable.

### Out of Scope
- `OfferDetailView` — it only uses the `CalendarDays` Lucide icon, not the `Calendar` component.
  (Spec for #230, the offer-detail mini calendar, will make its own range choice.)
- Any change to `OfferQuerySchema` / `GET /api/offers` — `activeFrom` / `activeTo` are
  `z.coerce.date().optional()` with no upper bound, so the API already accepts 2027+ dates.
- Disabling past dates or changing how ranges are selected.

## Data Contract
References: `specs/data/offer.schema.ts` — `OfferQuerySchema` (`activeFrom`, `activeTo`). Unchanged.

## API Contract
None. `GET /api/offers?activeFrom=…&activeTo=…` is unchanged.

## Design
1. Add `getCalendarNavRange(today: Date): { startMonth: Date; endMonth: Date }` in
   `src/lib/dates/calendarRange.ts` (new file, colocated `calendarRange.test.ts`):
   - `startMonth` = 1 January of `today`'s year − 1 (start of last year).
   - `endMonth` = 31 December of `today`'s year + 2 (end of the year two years ahead).
   - Bounds are exported constants (`CALENDAR_YEARS_BACK = 1`, `CALENDAR_YEARS_AHEAD = 2`) so the
     choice lives in one place. (See Open Question 1.)
2. In `src/components/ui/calendar.tsx`, when the caller passes neither `startMonth` nor `endMonth`
   **and** `captionLayout` is `"dropdown"` or `"dropdown-years"`, default them from
   `getCalendarNavRange(props.today ?? new Date())`. Explicit props always win. (See Open
   Question 2 for the alternative of setting it only at the two call sites.)
3. No change needed in `DateFilter.tsx` / `FilterDrawer.tsx` beyond what the shared default gives,
   unless Open Question 2 is answered "call sites".

## UI Behaviour
- Opening either date-range picker shows the same months as today (current month + next).
- The year dropdown lists last year, this year and the next two years (on 2026-12-19:
  2025, 2026, 2027, 2028).
- The next-month button stays enabled through December of the current year and into next year;
  it is disabled only at the final month of `endMonth`.
- Selecting a range that ends in a later year updates the trigger label (e.g.
  `01 Dec 2026 – 31 Jan 2027`) and, after Apply/selection, the URL `activeTo` param, exactly as
  ranges within the current year do today.

## Acceptance Criteria
- [ ] AC1: `getCalendarNavRange(new Date(2026, 11, 19))` returns `startMonth` = 2025-01-01 and
  `endMonth` = 2028-12-31; for `new Date(2027, 0, 1)` it returns 2026-01-01 and 2029-12-31
  (rolls over with no code change).
- [ ] AC2: In `DateFilter`, after opening the popover (`date-range-trigger`), the year dropdown(s)
  (`aria-label="Choose the Year"`) include next year and the year after that.
- [ ] AC3: In `FilterDrawer`, after expanding the Date Range section
  (`filter-section-toggle-dateRange` → `filter-section-dateRange`), the year dropdown(s) include
  next year.
- [ ] AC4: In both pickers, the "Go to the Next Month" button is enabled when the visible months are
  November–December of the current year (i.e. navigation can cross into next year).
- [ ] AC5: A caller that passes explicit `startMonth` / `endMonth` to `Calendar` keeps its own
  values (the default never overrides them); a `Calendar` with the default `captionLayout="label"`
  gets no injected bounds (behaviour unchanged).
- [ ] AC6: Selecting a range whose end date is in next year in `DateFilter` pushes a URL with
  `activeTo` set to that next-year date (same param format as today).

## Test Cases

| Test | Type | AC |
|------|------|----|
| `getCalendarNavRange` for 2026-12-19 → 2025-01-01 … 2028-12-31 | unit (`src/lib/dates/calendarRange.test.ts`) | AC1 |
| `getCalendarNavRange` for 2027-01-01 → 2026-01-01 … 2029-12-31 | unit | AC1 |
| `getCalendarNavRange` for leap day 2028-02-29 returns 2027-01-01 … 2030-12-31 (whole-year bounds) | unit | AC1 |
| `Calendar` with `captionLayout="dropdown"` + `today` 2026-12-19: year select options are exactly 2025–2028 | component (`src/components/ui/calendar.test.tsx`, new) | AC1, AC5 |
| `Calendar` with explicit `startMonth`/`endMonth` keeps them (year options match the props) | component | AC5 |
| `Calendar` with `captionLayout="label"` renders no year select and no injected bounds | component | AC5 |
| `DateFilter`: open popover → year select contains next year and next year + 1 | component (`DateFilter.test.tsx`) | AC2 |
| `DateFilter`: with clock at 2026-11-15, next-month button enabled while showing Nov–Dec 2026 | component | AC4 |
| `DateFilter`: pick 2026-12-01 → 2027-01-31 → `mockPush` called with `activeTo` for 2027-01-31 | component | AC6 |
| `FilterDrawer`: expand Date Range → year select contains next year | component (`FilterDrawer.test.tsx`) | AC3 |
| `FilterDrawer`: with clock at 2026-11-15, next-month button enabled while showing Nov–Dec 2026 | component | AC4 |
| Open the date-range popover on `/`, navigate past December of the current year, see next year's month caption | e2e (`e2e/date-range-next-year.spec.ts`, new) | AC2, AC4 |

Notes for tests:
- Pin the clock with `vi.useFakeTimers({ toFake: ["Date"] })` + `vi.setSystemTime(...)` (faking
  only `Date` keeps Testing Library's async utilities working), or pass `today` where the component
  forwards it. Restore with `vi.useRealTimers()` in `afterEach`.
- Year options are read from the `<select aria-label="Choose the Year">`; with `numberOfMonths={2}`
  there are two such selects, so use `getAllByLabelText` and assert on the first.
- The e2e test must not depend on DB data — it only opens the picker and navigates; use
  `page.clock.setFixedTime()` or compute the expected year from `new Date()` in the test.

## Edge Cases
- **Year rollover**: the range is computed at render from today, so 1 January needs no deploy.
  A tab left open across midnight on 31 Dec keeps the previous range until the next render — acceptable.
- **Server/client clock**: `Calendar` is a client component rendered inside a popover/accordion
  only after interaction, so there is no SSR hydration mismatch from `new Date()`.
- **Existing selection outside the range** (e.g. a saved preset or URL with `activeFrom=2023-…`):
  the trigger label still renders from the URL; the calendar opens at `defaultMonth`/today. No crash;
  the selected days simply aren't navigable. Out of scope to widen the range for this.
- **Timezone**: bounds are built with local `new Date(y, 0, 1)` / `new Date(y, 11, 31)`, matching
  how react-day-picker builds its own defaults.

## Documentation Impact
- README.md → "Known Limitations & Roadmap → Next up": tick/remove the #249 item when done.
- No CLAUDE.md change (no new architecture, endpoints or workflows).

## Open Questions
1. **How far forward/back should the picker reach?** Recommendation: start of last year through
   the end of the year two years ahead (issue's suggestion; Sri Lankan card offers rarely run
   more than ~12 months, and last year covers looking up recently expired offers with
   "Include expired"). Alternative: current year −1 … +1 (shorter dropdown).
2. **Shared default in `src/components/ui/calendar.tsx` vs. setting `startMonth`/`endMonth` at the two
   call sites?** Recommendation: shared default (only when `captionLayout` is a dropdown and no
   bounds are passed) so any future dropdown calendar — e.g. #230's mini calendar — can't hit the
   same bug. Trade-off: it edits a shadcn-generated file, so a future `npx shadcn add calendar`
   overwrite would drop it; the new `calendar.test.tsx` would catch that.
3. **Should the e2e test be added?** Recommendation: yes, one short test — the bug is a time bomb
   that recurs every January, and the unit tests fake the clock. If e2e runtime is a concern, the
   component tests alone satisfy AC2–AC4.

## Notes
- Do not use the deprecated `fromYear` / `toYear` props; v9 prefers `startMonth` / `endMonth`.
- react-day-picker source checked: v9.14.0 `getNavMonths()` and `getYearOptions()`.
