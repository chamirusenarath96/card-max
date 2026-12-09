# Feature: Pin GitHub Actions runner image so Playwright Chromium installs (092)

**GitHub Issue**: #200

**Also covers** (same root cause, one auto-created issue per failed daily run): #201, #202, #203, #204, #205, #206, #207, #208, #209, #210, #211, #212, #213, #214, #215, #216, #217, #218

## Status
- [x] Spec drafted
- [x] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
The daily crawler (`.github/workflows/crawler.yml`) has failed every run since 2026-11-19
(issues #200–#218). The failure is not in any scraper: the `Install Playwright Chromium`
step exits 1 before the crawler starts, with

```
Failed to install browsers
Error: ERROR: Playwright does not support chromium on ubuntu26.04-x64
```

GitHub moved the `ubuntu-latest` label to Ubuntu 26.04, which the installed
`@playwright/test` (`^1.59.1`) does not recognise. Because the crawler never runs, no
`crawler-summary.json` is written, which is why every issue says "Per-bank summary file
not available". No offers have been refreshed in production for ~3 weeks.

## Scope

### In Scope
- Pin `runs-on` to an explicit Ubuntu image that Playwright supports (`ubuntu-24.04`) in every
  workflow job that runs `npx playwright install`:
  - `.github/workflows/crawler.yml` (`crawl`)
  - `.github/workflows/ci.yml` (both jobs that install Chromium — lines ~97 and ~224 today)
  - `.github/workflows/scraper-smoke.yml`
  - `.github/workflows/brightdata-verify.yml`
- Optionally pin the remaining `ubuntu-latest` jobs (`ci`, `migrate`, `deploy`, `atlas-warmup`,
  `enrich`) to the same image so all workflows run on one known OS — implementer's call, note
  the decision in the PR.
- A regression guard: a unit test that parses every workflow under `.github/workflows/` and fails
  if any job containing a `playwright install` step uses `runs-on: ubuntu-latest`.
- A one-off manual `workflow_dispatch` run of the crawler after merge to confirm recovery.

### Out of Scope
- Upgrading `@playwright/test` to a release that supports Ubuntu 26.04 (a valid follow-up, but a
  bigger change that can shift visual-regression baselines; track separately).
- Any scraper, proxy (spec 078/085) or DB changes.
- Changing the failure-issue template in `crawler.yml` or de-duplicating repeated failure issues.
- Closing #200–#218 (the implementer closes the linked issues once the fix is verified).

## Data Contract
None — no change to `specs/data/offer.schema.ts`.

## API Contract
None — no change to `specs/api/openapi.yaml`.

## UI Behaviour
None directly. Once the crawler runs again, the site shows offers refreshed by the daily scrape.

## Acceptance Criteria
- [x] AC1: Every job in `.github/workflows/*.yml` that runs `npx playwright install` uses
  `runs-on: ubuntu-24.04` (not `ubuntu-latest`).
- [x] AC2: A Vitest test reads all workflow YAML files and fails if any job with a
  `playwright install` step has `runs-on: ubuntu-latest`; it passes on the fixed workflows.
- [ ] AC3: The `Install Playwright Chromium` step of `crawler.yml` succeeds on a manual
  `workflow_dispatch` run, and the `Run crawler` step executes and writes `crawler-summary.json`.
- [ ] AC4: The CI pipeline (`ci` → `e2e` → `migrate` → `deploy`) passes on the fix PR, proving the
  Playwright install in `ci.yml` also works on the pinned image.
- [x] AC5: `README.md` / `CLAUDE.md` note that workflows pin the Ubuntu image because of Playwright
  OS support, and that bumping the pin requires checking Playwright's supported-OS list.

## Test Cases

| Test | Type | AC |
|------|------|----|
| every workflow job with `playwright install` uses `runs-on: ubuntu-24.04` | unit | AC1, AC2 |
| guard test fails on a fixture workflow with `ubuntu-latest` + `playwright install` | unit | AC2 |
| guard test ignores jobs with no Playwright step (e.g. `atlas-warmup`) | unit | AC2 |
| manual crawler `workflow_dispatch` run completes the install + crawl steps | integration | AC3 |
| CI `e2e` job installs Chromium and runs Playwright on the fix PR | integration | AC4 |

Integration rows are verified by observing the GitHub Actions runs (`gh run list` / `gh run view`);
there is no mock-based approximation that proves the runner image works.

## Edge Cases
- A job using a `matrix` for `runs-on`: the guard test must resolve or flag it rather than pass silently.
- Composite action `./.github/actions/setup` installs Playwright in future: the guard should
  also scan `.github/actions/**/action.yml`, or the spec's test should note the gap.
- `ubuntu-24.04` is itself eventually retired by GitHub: the README note (AC5) tells the next person
  to check Playwright support before bumping.
- The crawler may still fail after the install step is fixed (e.g. a scraper or proxy issue that has been
  masked for 3 weeks). That is a new failure with a real per-bank summary and should get its own issue,
  not reopen this spec.

## Documentation Impact
- `README.md`: CI/crawler section — note the pinned runner image and why.
- `CLAUDE.md`: CI/CD Pipeline section — one line saying workflows pin `ubuntu-24.04` for Playwright
  compatibility and not to switch back to `ubuntu-latest` without checking Playwright's supported OS list.

## Notes
- Evidence: failing step logs in runs 44440636023 (2026-11-19, first failure) and 48005489231
  (2026-12-08, latest) both show the identical Playwright error.
- The CI workflow has not run since 2026-10-29, so its Playwright jobs are very likely broken the same
  way; the first PR to touch master will show it.
- `actions/checkout@v4` produces a `url.parse()` deprecation warning in the logs; it is unrelated and harmless.

## Implementation Notes
- `ci.yml` was already pinned to `ubuntu-24.04` on master; this change pins `crawler.yml`,
  `scraper-smoke.yml` and `brightdata-verify.yml` (Playwright jobs) and, for consistency,
  `atlas-warmup.yml` and `enrich.yml` (no Playwright) so every workflow runs on one known OS.
- Guard: `scripts/workflow-runner-guard.ts` + `scripts/workflow-runner-guard.test.ts`. It flags
  `-latest`, other explicit images, missing `runs-on`, block-form and `${{ matrix.* }}` expressions
  on any job that runs `playwright install`, and also asserts no composite action under
  `.github/actions/` installs Playwright (composite actions inherit the caller's runner).
- AC3 (manual crawler run) and AC4 (CI on the fix PR) are integration checks verified on GitHub Actions.
