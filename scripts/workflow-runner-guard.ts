/**
 * Workflow runner guard — spec 092.
 *
 * Playwright only supports specific Ubuntu releases. When GitHub moved the
 * `ubuntu-latest` label to Ubuntu 26.04, `npx playwright install` started
 * failing ("Playwright does not support chromium on ubuntu26.04-x64") and the
 * daily crawler stopped running (#200–#218).
 *
 * This module scans GitHub Actions workflow files and reports every job that
 * installs Playwright but does not run on the pinned runner image. It uses a
 * small indentation-based line scanner instead of a YAML library, because the
 * only structure needed is "jobs → <job> → runs-on / steps".
 */
import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";

/** The runner image every Playwright-installing job must use. */
export const PINNED_RUNNER = "ubuntu-24.04";

export interface WorkflowJob {
  /** Job id (the key under `jobs:`). */
  id: string;
  /** Raw `runs-on` value with quotes stripped, or null if absent. */
  runsOn: string | null;
  /** True if any line of the job runs `playwright install`. */
  installsPlaywright: boolean;
}

export interface GuardViolation {
  file: string;
  job: string;
  runsOn: string | null;
  reason: string;
}

const PLAYWRIGHT_INSTALL = /playwright\s+install/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function stripValue(raw: string): string {
  // Drop trailing comment, surrounding whitespace and quotes.
  const noComment = raw.replace(/\s+#.*$/, "").trim();
  return noComment.replace(/^["']|["']$/g, "");
}

/** Parse the jobs of a workflow file's text. */
export function parseWorkflowJobs(yamlText: string): WorkflowJob[] {
  const lines = yamlText.split(/\r?\n/);
  const jobs: WorkflowJob[] = [];

  const jobsIdx = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
  if (jobsIdx === -1) return jobs;

  let jobIndent: number | null = null;
  let current: WorkflowJob | null = null;

  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;

    const indent = indentOf(line);
    if (indent === 0) break; // left the `jobs:` block

    if (jobIndent === null) jobIndent = indent;

    const keyMatch = line.trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/);

    if (indent === jobIndent && keyMatch) {
      current = { id: keyMatch[1], runsOn: null, installsPlaywright: false };
      jobs.push(current);
      continue;
    }

    if (!current) continue;

    if (indent === jobIndent + 2 && keyMatch && keyMatch[1] === "runs-on") {
      const value = stripValue(keyMatch[2]);
      if (value !== "") {
        current.runsOn = value;
      } else {
        // Block form (list / mapping) — collect the nested lines verbatim.
        const nested: string[] = [];
        while (i + 1 < lines.length && (lines[i + 1].trim() === "" || indentOf(lines[i + 1]) > indent)) {
          i++;
          if (lines[i].trim() !== "") nested.push(lines[i].trim());
        }
        current.runsOn = nested.join(" ");
      }
      continue;
    }

    if (PLAYWRIGHT_INSTALL.test(line)) current.installsPlaywright = true;
  }

  return jobs;
}

/** Return violations for one workflow file's text. */
export function checkWorkflow(file: string, yamlText: string): GuardViolation[] {
  const violations: GuardViolation[] = [];
  for (const job of parseWorkflowJobs(yamlText)) {
    if (!job.installsPlaywright) continue;
    if (job.runsOn === PINNED_RUNNER) continue;

    let reason: string;
    if (job.runsOn === null) reason = "job installs Playwright but has no runs-on";
    else if (job.runsOn.includes("${{")) reason = `runs-on is an expression (${job.runsOn}); it cannot be verified — pin it to ${PINNED_RUNNER}`;
    else if (job.runsOn.includes("latest")) reason = `runs-on uses a floating '-latest' image; pin it to ${PINNED_RUNNER}`;
    else reason = `runs-on is '${job.runsOn}'; Playwright jobs must use ${PINNED_RUNNER}`;

    violations.push({ file, job: job.id, runsOn: job.runsOn, reason });
  }
  return violations;
}

/** Scan every workflow under `.github/workflows/` of a repo root. */
export function checkRepoWorkflows(repoRoot: string): GuardViolation[] {
  const dir = join(repoRoot, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .flatMap((f) => checkWorkflow(`.github/workflows/${f}`, readFileSync(join(dir, f), "utf8")));
}

/**
 * Composite actions have no `runs-on` of their own — they inherit the caller's
 * runner. Return the composite actions that install Playwright so the guard can
 * flag that gap (spec 092 edge case) instead of passing silently.
 */
export function compositeActionsInstallingPlaywright(repoRoot: string): string[] {
  const dir = join(repoRoot, ".github", "actions");
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    for (const file of ["action.yml", "action.yaml"]) {
      const p = join(dir, name, file);
      if (existsSync(p) && PLAYWRIGHT_INSTALL.test(readFileSync(p, "utf8"))) {
        found.push(`.github/actions/${name}/${file}`);
      }
    }
  }
  return found;
}
