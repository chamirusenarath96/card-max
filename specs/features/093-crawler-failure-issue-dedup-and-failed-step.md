# Feature: Crawler failure issues — one issue per root cause, with the failed step and error (093)

**GitHub Issue**: #221

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
Issue #221 (`[Crawler] Daily scrape failed — 2026-12-09`) has the **same root cause as #200–#218**,
which spec 092 already fixed. Run 48232310172 ran on commit `810ed62`, before the fix
(`5904c4c`, PR #220, merged 2026-12-09 12:12 UTC). Its `Install Playwright Chromium` step failed with
the error spec 092 documents:

```
Failed to install browsers
Error: ERROR: Playwright does not support chromium on ubuntu26.04-x64
```

So #221 needs no new code fix. It is the 20th copy of one failure. The "Notify on failure" step in
`.github/workflows/crawler.yml` opens a **new** issue on every failed run, and the issue body only
says *"Per-bank summary file not available — check workflow logs"*. That gives no hint that the
crawler never started. A human or the spec-writer has to open the logs every time to find out
whether the failure is new. This spec:

1. Closes the loop on #221: confirm a crawler run on the pinned runner gets past the install step
   (finishing spec 092's open AC3).
2. Changes the failure notification so a repeat of an already-reported failure **comments on the
   existing open issue** instead of opening a new one, and every report names the **failed step**
   and shows the **tail of its output**.

Spec 092 explicitly left "changing the failure-issue template in `crawler.yml` or de-duplicating
repeated failure issues" out of scope. This spec is that follow-up.

## Scope

### In Scope
- **Verification of #221**: after a scheduled or `workflow_dispatch` crawler run on `5904c4c` or later,
  check that `Install Playwright Chromium` succeeds and `Run crawler` runs. (When this spec was drafted,
  2026-12-10 00:02 UTC, no crawler run had happened since the fix.) Then close #221 and record the run ID
  in this spec's Implementation Notes.
- **Failed step detection**: the notify step works out which step of the current job failed by calling
  `github.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: context.runId })`. It finds the
  job named `Scrape Bank Offers` and takes the first step with `conclusion === "failure"`. This needs
  `actions: read` added to the `crawl` job's `permissions` block (today the block only has
  `issues: write`).
- **Error excerpt**: the `Install Playwright Chromium` and `Run crawler` steps write their output to
  log files (e.g. `set -o pipefail; npx playwright install chromium --with-deps 2>&1 | tee playwright-install.log`
  and the same for `npm run crawler` → `crawler.log`). The notify step adds the last 30 lines of the
  failed step's log file to the issue/comment in a fenced code block. If the file is missing, it says so.
  Job logs cannot be downloaded through the API while the job is still running, which is why the step
  writes its own log files.
- **Failure signature**: a short, stable string made from the failed step name plus the first line of
  the excerpt that matches `/error/i`, with timestamps and run-specific numbers removed. If no line
  matches, use the step name alone. When `crawler-summary.json` exists, add the sorted list of banks
  whose `status` is not success. The signature is stored in the issue body as a hidden marker:
  `<!-- crawler-failure-signature: <signature> -->`.
- **De-duplication**: before creating an issue, list open issues labelled `crawler` whose title starts
  with `[Crawler] Daily scrape failed`. If one has a body containing the same signature marker,
  **add a comment** to it (date, workflow run URL, failed step, excerpt) and do not create a new issue.
  If none matches, create a new issue as today (same title format, same `['bug', 'urgent', 'crawler']`
  labels, same checklist), plus a new `### Failed step` section and the marker.
- Move the notification logic out of the inline `github-script` block into a CommonJS module,
  `scripts/crawler-failure-issue.cjs`. It exports one function that takes `{ github, context, fs, core }`.
  The workflow calls it with
  `require(\`${process.env.GITHUB_WORKSPACE}/scripts/crawler-failure-issue.cjs\`)(...)`. This makes the
  logic unit-testable with Vitest, which already collects `scripts/**/*.test.ts`.
- Keep the existing per-bank summary section (JSON block + table) unchanged when
  `crawler-summary.json` exists.

### Out of Scope
- Any scraper, proxy or DB change.
- The same treatment for `enrich.yml` and `ci.yml`'s `migrate`/`deploy` notifications (see Open Question 2).
- Closing the 19 already-spec'd duplicates #200–#218. The implementer of spec 092 owns those.
- Upgrading `@playwright/test` (already a follow-up noted in spec 092).
- The `Security Audit` job failure on the `5904c4c` master push (CI run for PR #220's merge). That is
  separate and should get its own issue if it keeps failing.

## Data Contract
None. No change to `specs/data/offer.schema.ts`. `crawler-summary.json` is read with its current shape
(`{ summaries: [{ bank, status, scraped, error, durationMs }] }`), the same fields the inline script
reads today.

## API Contract
None. No change to `specs/api/openapi.yaml`. Uses the GitHub REST API only:
`actions.listJobsForWorkflowRun`, `issues.listForRepo`, `issues.create`, `issues.createComment`.

## UI Behaviour
None in the web app. On GitHub: a crawler that keeps failing the same way produces **one** open issue
with one comment per failed day, instead of one issue per day. Each issue/comment says which step
failed and shows the last lines of its output.

## Acceptance Criteria
- [ ] AC1: A crawler run on commit `5904c4c` or later completes `Install Playwright Chromium`
  successfully and starts `Run crawler`. Its run ID is recorded in this spec, and #221 is closed with
  a comment linking to spec 092 and that run.
- [ ] AC2: When the crawl job fails, the issue or comment names the failed step, worked out from
  `listJobsForWorkflowRun` for the current run and job `Scrape Bank Offers`.
- [ ] AC3: The issue or comment includes the last 30 lines of the failed step's log file in a fenced
  block. If that file does not exist, it includes the sentence "Step output not captured".
- [ ] AC4: A new failure issue's body contains exactly one `<!-- crawler-failure-signature: … -->`
  marker. Two runs that fail at the same step with the same error line produce the same signature,
  even when timestamps or run IDs in the log differ.
- [ ] AC5: If an open `crawler` issue titled `[Crawler] Daily scrape failed …` has the same signature,
  the step adds a comment to it and creates **no** new issue.
- [ ] AC6: If no open issue has the same signature (including when every match is closed), the step
  creates a new issue with the current title format, labels `['bug', 'urgent', 'crawler']`, the existing
  checklist, a `### Failed step` section and the signature marker.
- [ ] AC7: When `crawler-summary.json` exists, the per-bank summary section is rendered as it is today,
  and the failing bank names are part of the signature.
- [ ] AC8: The `crawl` job declares `permissions: { issues: write, actions: read }`. The install and
  crawl steps still fail the job when their command fails (`set -o pipefail` with `tee`).
- [ ] AC9: If the GitHub API call to find the failed step, or the call to list issues, throws, the
  step falls back to creating a new issue (failed step shown as "unknown"). A failure is never silently
  dropped.

## Test Cases

| Test | Type | AC |
|------|------|----|
| a crawler run on `5904c4c`+ passes `Install Playwright Chromium` and reaches `Run crawler` (observed via `gh api …/actions/runs`) | integration | AC1 |
| picks the first `conclusion: "failure"` step of job `Scrape Bank Offers` from a mocked `listJobsForWorkflowRun` response | unit | AC2 |
| ignores steps from other jobs and steps with `conclusion: "skipped"` | unit | AC2 |
| includes the last 30 lines of `playwright-install.log` when the install step failed | unit | AC3 |
| includes the last 30 lines of `crawler.log` when `Run crawler` failed | unit | AC3 |
| writes "Step output not captured" when the log file is missing | unit | AC3 |
| signature is the same for two logs that differ only in timestamps / run IDs | unit | AC4 |
| signature differs when the failed step differs | unit | AC4 |
| signature falls back to the step name when no line matches `/error/i` | unit | AC4 |
| comments on the open issue with a matching marker and does not call `issues.create` | unit | AC5 |
| ignores open crawler issues without a marker or with a different marker → creates a new issue | unit | AC6 |
| created issue has title `[Crawler] Daily scrape failed — YYYY-MM-DD`, labels `bug,urgent,crawler`, the checklist and `### Failed step` | unit | AC6 |
| renders the per-bank summary table and adds failing banks to the signature when `crawler-summary.json` exists | unit | AC7 |
| `crawler.yml` `crawl` job has `issues: write` and `actions: read`; install and crawl steps use `set -o pipefail` with `tee` (YAML parse test, like `workflow-runner-guard.test.ts`) | unit | AC8 |
| `listJobsForWorkflowRun` rejects → still creates an issue with failed step "unknown" | unit | AC9 |
| `issues.listForRepo` rejects → still creates an issue | unit | AC9 |

All unit tests go in `scripts/crawler-failure-issue.test.ts`, with `github`, `context`, `core` and `fs`
mocked (no real network calls). There are no component or e2e rows because no web-app page or route
changes. The AC1 integration row is checked by looking at the GitHub Actions run; a mock cannot prove
the runner image works.

## Edge Cases
- **Several open duplicates already exist** (e.g. #200–#221 before cleanup): they have no marker, so
  the first failure after this ships opens one new marked issue. Later repeats comment on that one.
- **Two different failures on the same day** (e.g. a manual re-run fails differently): different
  signatures, so two issues. That is correct.
- **Matching issue was closed** (someone thought it was fixed and it came back): only open issues are
  checked, so a new issue is created. Open Question 1 covers whether to reopen instead.
- **More than 100 open crawler issues**: list with `per_page=100`. If there are more, page through
  them or accept that very old matches may be missed. The implementer chooses and notes it in the PR.
- **The notify step itself fails** (e.g. a bad `require` path): the job already failed. Make the
  `require` path absolute (`GITHUB_WORKSPACE`) and cover the module with tests so this does not regress.
  Today's inline script has the same single point of failure.
- **Log files with secrets**: only the last 30 lines of our own step output are posted. GitHub masks
  registered secrets in Actions logs, but `tee`'d files are **not** masked. The implementer must check
  that the crawler does not print `MONGODB_URI` / Bright Data credentials. If unsure, run the excerpt
  through a redaction pass for `mongodb(\+srv)?://\S+` and `Authorization: \S+`.

## Documentation Impact
- `README.md`: in the crawler / scheduled automation section, note that repeat crawler failures are
  grouped into one issue by failure signature, and that each report names the failed step.
- `CLAUDE.md` "Scheduled Automation": one sentence saying `crawler.yml` comments on an open issue with
  the same failure signature instead of creating a new one, so the spec-writer only sees one untriaged
  issue per crawler root cause. (`enrich.yml` / `ci.yml` stay as they are unless Open Question 2 is
  answered "yes".)

## Open Questions
1. **Reopen a closed matching issue, or open a new one?** If a failure with a known signature comes
   back after its issue was closed, should the step reopen the old issue or create a new one?
   *Recommendation*: create a new issue (as this spec says). Reopening can quietly bring back an issue
   whose spec has already been implemented and closed, and the lifecycle labels (`spec-drafted` /
   `approved`) on it would then be wrong. A new issue goes through triage again.
2. **Apply the same de-duplication to `enrich.yml` and `ci.yml` (`migrate`, `deploy`)?** They use the
   same create-every-time pattern (`enrich.yml:45`, `ci.yml:162`, `ci.yml:306`).
   *Recommendation*: not in this spec. Ship it for the crawler first, the only pipeline that has
   produced a run of duplicates (#168–#176, #200–#221). Then generalise the module in a follow-up if it
   works well.
3. **Should a de-duplicated comment remove the issue from the spec-writer's queue?** A comment on an
   issue that is already `spec-drafted`/`approved` does not change its labels, so the spec-writer will
   not pick it up again. *Recommendation*: yes, that is what we want. A repeat of a known failure needs
   no new spec. If the same failure keeps happening *after* its fix is merged, the daily comments on the
   open issue show that.

## Notes
- Evidence for #221: job log of run 48232310172 (2026-12-09 04:57 UTC, head `810ed62`). Step
  `Install Playwright Chromium` = failure, `Run crawler` = skipped, runner label `ubuntu-latest`.
  `crawler.yml` on master (`5904c4c`) now has `runs-on: ubuntu-24.04`.
- Scheduled runs start hours after the `30 20 * * *` cron (the runs behind #200–#221 started anywhere from
  ~4 to ~24 hours after the cron time), so do not read the lack of a run soon after the cron time as a failure.
- The existing inline script calls `github.rest.issues.create` without `await`. The new module should
  `await` every API call so errors reach the AC9 fallback.
