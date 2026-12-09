import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { resolve } from "path";
import {
  PINNED_RUNNER,
  parseWorkflowJobs,
  checkWorkflow,
  checkRepoWorkflows,
  compositeActionsInstallingPlaywright,
} from "./workflow-runner-guard";

const REPO_ROOT = resolve(__dirname, "..");

const FIXTURE_BAD = `
name: Bad
on: push
jobs:
  crawl:
    name: Crawl
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install Playwright Chromium
        run: npx playwright install chromium --with-deps
`;

const FIXTURE_MIXED = `
name: Mixed
on: push
jobs:
  warmup:
    runs-on: ubuntu-latest   # no Playwright here
    steps:
      - run: echo hi
  e2e:
    runs-on: "ubuntu-24.04"
    steps:
      - run: npx playwright install --with-deps chromium
`;

const FIXTURE_MATRIX = `
jobs:
  smoke:
    strategy:
      matrix:
        os: [ubuntu-latest, ubuntu-24.04]
    runs-on: \${{ matrix.os }}
    steps:
      - run: npx playwright install chromium
`;

const FIXTURE_BLOCK_AND_MISSING = `
jobs:
  block:
    runs-on:
      - self-hosted
      - linux
    steps:
      - run: npx playwright install chromium
  missing:
    steps:
      - run: |
          npm ci
          npx playwright install chromium
`;

describe("workflow runner guard (spec 092)", () => {
  // AC1 + AC2 — the real workflows in this repo
  it(`every workflow job with playwright install uses runs-on: ${PINNED_RUNNER}`, () => {
    expect(checkRepoWorkflows(REPO_ROOT)).toEqual([]);
  });

  it("actually finds Playwright jobs in the real workflows (guard is not vacuous)", () => {
    // crawler.yml, scraper-smoke.yml, brightdata-verify.yml and ci.yml's e2e + deploy jobs
    const dir = resolve(REPO_ROOT, ".github/workflows");
    const pwJobs = readdirSync(dir)
      .flatMap((f) => parseWorkflowJobs(readFileSync(resolve(dir, f), "utf8")))
      .filter((j) => j.installsPlaywright);
    expect(pwJobs.length).toBeGreaterThanOrEqual(5);
    expect(pwJobs.every((j) => j.runsOn === PINNED_RUNNER)).toBe(true);
  });

  it("no composite action installs Playwright (it would inherit an unchecked runner)", () => {
    expect(compositeActionsInstallingPlaywright(REPO_ROOT)).toEqual([]);
  });

  // AC2 — fails on a fixture with ubuntu-latest + playwright install
  it("flags a fixture workflow with ubuntu-latest + playwright install", () => {
    const v = checkWorkflow("bad.yml", FIXTURE_BAD);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ file: "bad.yml", job: "crawl", runsOn: "ubuntu-latest" });
    expect(v[0].reason).toMatch(/latest/);
  });

  // AC2 — ignores jobs without a Playwright step
  it("ignores jobs with no Playwright step and accepts a quoted pinned runner", () => {
    const jobs = parseWorkflowJobs(FIXTURE_MIXED);
    expect(jobs).toEqual([
      { id: "warmup", runsOn: "ubuntu-latest", installsPlaywright: false },
      { id: "e2e", runsOn: "ubuntu-24.04", installsPlaywright: true },
    ]);
    expect(checkWorkflow("mixed.yml", FIXTURE_MIXED)).toEqual([]);
  });

  // Edge case — matrix runs-on must be flagged, not pass silently
  it("flags a matrix/expression runs-on as unverifiable", () => {
    const v = checkWorkflow("matrix.yml", FIXTURE_MATRIX);
    expect(v).toHaveLength(1);
    expect(v[0].reason).toMatch(/expression/);
  });

  it("flags block-form and missing runs-on on Playwright jobs", () => {
    const v = checkWorkflow("block.yml", FIXTURE_BLOCK_AND_MISSING);
    expect(v.map((x) => x.job)).toEqual(["block", "missing"]);
    expect(v[0].runsOn).toBe("- self-hosted - linux");
    expect(v[1].reason).toMatch(/no runs-on/);
  });

  it("flags a different explicit image", () => {
    const v = checkWorkflow("old.yml", FIXTURE_BAD.replace("ubuntu-latest", "ubuntu-22.04"));
    expect(v[0].reason).toMatch(/ubuntu-22\.04/);
  });

  it("returns no jobs for a file without a jobs block", () => {
    expect(parseWorkflowJobs("name: x\non: push\n")).toEqual([]);
  });
});
