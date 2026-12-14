# Feature: Persist applied filters to localStorage (098)

**GitHub Issue**: #229

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
Filters live only in the URL query string today. If a user comes back to the site from a bare URL,
or a fresh tab, their bank/category/offer-type/sort selection is gone. This feature saves the last
applied filters to `localStorage` and restores them on a later visit when the URL has no filters.
A shared link with filters in it still wins.

## Scope

### In Scope
- Save the applied filter set whenever the user applies or clears filters. The set is `bank[]`,
  `category[]`, `offerType[]`, `sort`, `includeExpired`, and `activeFrom`/`activeTo`.
- On load of the home page (`/`), restore the saved filters, but **only** when the URL has **no**
  filter params. The restore happens by replacing the URL (`router.replace`) with the saved
  params, so the existing URL-driven server rendering stays the single source of truth.
- Validate stored data with Zod (a subset of `OfferQuerySchema`) before use. Bad, stale or
  unknown-enum data is thrown away and removed from storage.
- A storage key with a version, e.g. `card-max:filters:v1`.
- Safe fallback when `localStorage` is unavailable or throws (private mode, quota, disabled):
  no error, no persistence.
- Clearing all filters ("All"/reset) also clears the saved state, so the next visit shows defaults.

### Out of Scope
- Server-side or per-account persistence.
- Persisting the free-text search `q`, pagination `page`, or `limit`.
- Changes to saved filter presets (`useFilterPresets`). That is a separate, named-preset feature.

## Data Contract
References: `specs/data/offer.schema.ts`, the `OfferQuerySchema` fields `bank`, `category`,
`offerType`, `sort`, `includeExpired`, `activeFrom` and `activeTo`. These are reused, via `.pick()`,
to validate the stored payload. The schema file itself does not change.

Stored shape (JSON):
```json
{ "v": 1, "savedAt": "2026-12-14T00:00:00.000Z", "params": { "bank": ["hnb"], "sort": "expiringSoon" } }
```

## API Contract

### Endpoints
```
GET /api/offers
```
No change. Restored filters reach the API through the URL, as they do today.

## UI Behaviour
- A user applies filters (e.g. HNB + Dining, sort Expiring Soon), closes the tab, and later opens
  `/`. The URL changes to `/?bank=hnb&category=dining&sort=expiringSoon`, and the grid and filter
  drawer show those filters.
- A user opens a shared link `/?bank=combank`. The link's filters are used as they are, with
  nothing merged from storage. The applied link filters then become the new saved state, because
  they are what the user is now looking at.
- Restoring must not cause a visible loop or a double navigation. It runs at most once per page
  load.

## Acceptance Criteria
- [ ] AC1: Applying filters writes the applied set to `localStorage["card-max:filters:v1"]`.
- [ ] AC2: Loading `/` with no filter query params and a valid saved state calls `router.replace` once with the saved params.
- [ ] AC3: Loading `/` when the URL already has any filter param does **not** restore from storage. URL params take precedence.
- [ ] AC4: Bad JSON, a wrong version, or values that fail Zod validation (e.g. an unknown bank) are ignored, the key is removed, and defaults are shown.
- [ ] AC5: If `localStorage.getItem` or `setItem` throws, the page renders normally with no unhandled error and no persistence.
- [ ] AC6: Resetting or clearing all filters removes the saved key.
- [ ] AC7: `q`, `page` and `limit` are never saved or restored.
- [ ] AC8: A saved `activeTo` date in the past is dropped on restore (stale date range). The other saved filters are still restored.

## Test Cases

| Test | Type | AC |
|------|------|----|
| `usePersistedFilters` (or equivalent hook) saves picked params on apply | unit (`src/hooks/usePersistedFilters.test.ts`) | AC1, AC7 |
| restores via `router.replace` when URL has no filter params | unit | AC2 |
| does not restore when URL has filter params | unit | AC3 |
| corrupt JSON / wrong version / invalid enum → ignored + key removed | unit | AC4 |
| `localStorage` throwing on get/set → no throw | unit | AC5 |
| clear-all removes key | unit / component (`FilterDrawer.test.tsx`) | AC6 |
| past `activeTo` dropped, other params kept | unit | AC8 |
| apply HNB filter → reload bare `/` → URL restored to `bank=hnb` and chip pressed | e2e (`e2e/persist-filters.spec.ts`) | AC1, AC2 |
| visit `/?bank=combank` with different saved state → URL stays `bank=combank` | e2e | AC3 |

## Edge Cases
- Several tabs: last write wins. No cross-tab sync is needed.
- New enum values added later: older saved data is still valid. Removed enum values fail validation, and the whole payload is thrown away (AC4).
- SSR: storage is read only on the client (inside an effect), never during server render.
- The filter preset chips write filters through the URL, so they are saved the same way.

## Documentation Impact
None. (README "Features" list may optionally mention filter persistence.)

## Notes
- Follow the existing localStorage helpers in `src/hooks/useFilterPresets.ts` and
  `src/hooks/useDismissedAnnouncement.ts` (try/catch around storage access).
- Filter state is URL-driven: `src/app/page.tsx` reads `searchParams` on the server, and
  `FilterDrawer` pushes params. The restore must go through the URL rather than a parallel
  client-side state.
