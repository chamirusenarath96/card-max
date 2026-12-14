/**
 * Image coverage report — spec 086 (AC1, AC2)
 * Model and fetch are mocked; no DB or network.
 * // TODO: integration test needs real DB — run `npx tsx scripts/image-coverage-report.ts` against Atlas manually.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const findMock = vi.hoisted(() => vi.fn());
const writeMocks = vi.hoisted(() => ({
  save: vi.fn(),
  updateOne: vi.fn(),
  updateMany: vi.fn(),
  insertMany: vi.fn(),
  create: vi.fn(),
  deleteMany: vi.fn(),
  deleteOne: vi.fn(),
  bulkWrite: vi.fn(),
  findOneAndUpdate: vi.fn(),
  replaceOne: vi.fn(),
}));

vi.mock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
vi.mock("../crawler/utils/db", () => ({
  connectDb: vi.fn().mockResolvedValue(undefined),
  disconnectDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/models/offer.model", () => ({
  OfferModel: { find: findMock, ...writeMocks },
}));
vi.mock("node:fs", () => ({ default: { writeFileSync: vi.fn() }, writeFileSync: vi.fn() }));

import fs from "node:fs";
import { buildCoverageReport, formatMarkdown, checkUrl, main, CAUSES } from "./image-coverage-report";

const o = (bank: string, merchant: string, merchantLogoUrl?: string) => ({ bank, merchant, merchantLogoUrl });

describe("buildCoverageReport (AC1)", () => {
  it("aggregates per-bank totals, missing/broken counts and the four cause buckets", async () => {
    const offers = [
      o("amex_ntb", "A"),
      o("amex_ntb", "B"),
      o("hnb", "Keells", "https://ok.example.com/k.png"),
      o("hnb", "Arpico"),
      o("hnb", "Dead", "https://dead.example.com/d.png"),
      o("hnb", "Blank", "  "),
    ];
    const checker = vi.fn(async (url: string) => !url.includes("dead"));
    const rows = await buildCoverageReport(offers, checker);

    expect(rows.map((r) => r.bank)).toEqual(["amex_ntb", "hnb"]);
    const [amex, hnb] = rows;
    expect(amex).toMatchObject({ total: 2, missing: 2, missingPct: 100, broken: 0 });
    expect(amex!.causes).toEqual({ bank_publishes_none: 2, no_url_scraped: 0, url_broken: 0, generic_site_image: 0 });
    expect(hnb).toMatchObject({ total: 4, missing: 2, missingPct: 50, broken: 1, brokenPct: 25 });
    expect(hnb!.causes).toEqual({ bank_publishes_none: 0, no_url_scraped: 2, url_broken: 1, generic_site_image: 0 });
    expect(Object.keys(hnb!.causes).sort()).toEqual([...CAUSES].sort());
    // each distinct URL checked once
    expect(checker).toHaveBeenCalledTimes(2);
  });

  it("detects generic_site_image when ≥ 5 distinct merchants of one bank share a URL", async () => {
    const shared = "https://combank.lk/og-image.jpg";
    const offers = ["M1", "M2", "M3", "M4", "M5"].map((m) => o("commercial_bank", m, shared));
    // the same URL on only 4 merchants of another bank is NOT generic for that bank
    offers.push(...["X1", "X2", "X3", "X4"].map((m) => o("hnb", m, shared)));
    const rows = await buildCoverageReport(offers, async () => true);
    const combank = rows.find((r) => r.bank === "commercial_bank")!;
    const hnb = rows.find((r) => r.bank === "hnb")!;
    expect(combank.causes.generic_site_image).toBe(5);
    expect(hnb.causes.generic_site_image).toBe(0);
  });

  it("does not count 5 offers of the same merchant as generic", async () => {
    const offers = Array.from({ length: 5 }, () => o("hnb", "Keells", "https://x.example.com/k.png"));
    const rows = await buildCoverageReport(offers, async () => true);
    expect(rows[0]!.causes.generic_site_image).toBe(0);
  });

  it("formats a Markdown table with one row per bank", async () => {
    const rows = await buildCoverageReport([o("hnb", "A")], async () => true);
    const md = formatMarkdown(rows);
    expect(md).toContain("| Bank | Active | Missing URL | Broken URL |");
    expect(md).toContain("| hnb | 1 | 1 (100%) | 0 (0%) | 0 | 1 | 0 | 0 |");
  });
});

describe("checkUrl", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns true on HEAD 2xx", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    expect(await checkUrl("https://a.example.com")).toBe(true);
  });

  it("falls back to a ranged GET when HEAD is rejected", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 405 })
      .mockResolvedValueOnce({ ok: true, status: 206 });
    vi.stubGlobal("fetch", fetchMock);
    expect(await checkUrl("https://a.example.com")).toBe(true);
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: "GET", headers: { Range: "bytes=0-0" } });
  });

  it("returns false on 404 and on network error/timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    expect(await checkUrl("https://a.example.com")).toBe(false);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("aborted")));
    expect(await checkUrl("https://a.example.com")).toBe(false);
  });
});

describe("main (AC2: read-only)", () => {
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://localhost/test";
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.MONGODB_URI;
    vi.unstubAllGlobals();
  });

  it("reads active offers, writes the JSON file, and never writes to the database", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    const lean = vi.fn().mockResolvedValue([o("hnb", "A", "https://a.example.com/a.png"), o("hnb", "B")]);
    findMock.mockReturnValue({ select: vi.fn().mockReturnValue({ lean }) });

    await main();

    expect(findMock).toHaveBeenCalledWith({ isExpired: false });
    for (const fn of Object.values(writeMocks)) expect(fn).not.toHaveBeenCalled();
    expect(fs.writeFileSync).toHaveBeenCalledWith("image-coverage-report.json", expect.stringContaining('"bank": "hnb"'));
  });
});
