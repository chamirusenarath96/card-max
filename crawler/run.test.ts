/**
 * Crawler run pipeline — unit tests
 * Spec: specs/features/002-crawler.md (AC6, AC7, AC8)
 *
 * Tests that Promise.allSettled isolation means one failing scraper does not
 * prevent the others from running, and that the JSON summary is logged.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

// Spec 086: run.ts resolves missing merchant images via logo.ts — never hit the
// network from unit tests. Individual tests override this with vi.doMock.
vi.mock("./utils/logo", () => ({
  resolveMerchantImage: vi.fn().mockResolvedValue(undefined),
}));

describe("crawler run pipeline", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    delete process.env.MONGODB_URI;
  });

  it("continues running other scrapers when one fails (AC6)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const upsertMock = vi
      .fn()
      .mockResolvedValue({ inserted: 0, updated: 0, skipped: 0 });
    const expireMock = vi.fn().mockResolvedValue(0);

    vi.doMock("dotenv", () => ({
      default: { config: vi.fn() },
      config: vi.fn(),
    }));

    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: upsertMock,
      expireStaleOffers: expireMock,
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: vi.fn().mockResolvedValue(undefined),
    }));

    vi.doMock("./scrapers/combank", () => ({
      scrape: vi.fn().mockRejectedValue(new Error("combank network error")),
    }));
    vi.doMock("./scrapers/sampath", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/hnb", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/ntb", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/amex", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/peoples_bank", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/boc", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/dfcc", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));

    // Dynamic import triggers main() which runs the pipeline
    await import("./run");

    // Wait for main() to call process.exit (mocked async ops resolve instantly)
    await vi.waitFor(
      () => {
        expect(exitSpy).toHaveBeenCalled();
      },
      { timeout: 5000 }
    );

    // exit(1) because combank failed (hasError=true)
    expect(exitSpy).toHaveBeenCalledWith(1);

    // sampath, hnb, ntb, amex, peoples_bank, boc, dfcc each ran their upsert (7 calls)
    expect(upsertMock).toHaveBeenCalledTimes(7);

    // Structured JSON summary was logged to stdout (AC8)
    const summaryCall = logSpy.mock.calls.find(
      (args) => typeof args[0] === "string" && args[0].includes("summaries")
    );
    expect(summaryCall).toBeDefined();
    const summary = JSON.parse(summaryCall![0] as string);
    expect(summary.errors).toBe(1);
    expect(summary.summaries).toHaveLength(8);

    const combankEntry = summary.summaries.find(
      (s: { bank: string }) => s.bank === "commercial_bank"
    );
    const sampathEntry = summary.summaries.find(
      (s: { bank: string }) => s.bank === "sampath_bank"
    );
    expect(combankEntry.status).toBe("error");
    expect(sampathEntry.status).toBe("success");
    // spec 091 AC9: the DFCC scraper runs and has its own summary row
    const dfccEntry = summary.summaries.find(
      (s: { bank: string }) => s.bank === "dfcc_bank"
    );
    expect(dfccEntry).toMatchObject({ bank: "dfcc_bank", status: "success" });
  });

  it("exits with 0 when all scrapers succeed (AC7)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    vi.doMock("dotenv", () => ({
      default: { config: vi.fn() },
      config: vi.fn(),
    }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: vi.fn().mockResolvedValue({ inserted: 1, updated: 0, skipped: 0 }),
      expireStaleOffers: vi.fn().mockResolvedValue(0),
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("./scrapers/combank", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/sampath", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/hnb", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/ntb", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/amex", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/peoples_bank", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/boc", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("./scrapers/dfcc", () => ({
      scrape: vi.fn().mockResolvedValue([]),
    }));

    await import("./run");

    await vi.waitFor(
      () => {
        expect(exitSpy).toHaveBeenCalled();
      },
      { timeout: 5000 }
    );

    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("exits with 0 when a bank returns 0 offers but baseline had active offers (063 AC4) — zero_offers does not set hasError", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.doMock("dotenv", () => ({
      default: { config: vi.fn() },
      config: vi.fn(),
    }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: vi.fn().mockResolvedValue({ inserted: 0, updated: 0, skipped: 0 }),
      expireStaleOffers: vi.fn().mockResolvedValue(0),
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({ sampath_bank: 12 }),
      saveCrawlerRun: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("./utils/failureAlerts", async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const actual = await vi.importActual("./utils/failureAlerts") as any;
      return { ...actual, reportFailures: vi.fn().mockResolvedValue(undefined) };
    });
    vi.doMock("./scrapers/combank", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "commercial_bank" }]) }));
    vi.doMock("./scrapers/sampath", () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    vi.doMock("./scrapers/hnb", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "hnb" }]) }));
    vi.doMock("./scrapers/ntb", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "nations_trust_bank" }]) }));
    vi.doMock("./scrapers/amex", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "amex_ntb" }]) }));
    vi.doMock("./scrapers/peoples_bank", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "peoples_bank" }]) }));
    vi.doMock("./scrapers/boc", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "bank_of_ceylon" }]) }));
    vi.doMock("./scrapers/dfcc", () => ({ scrape: vi.fn().mockResolvedValue([{ bank: "dfcc_bank" }]) }));

    await import("./run");

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("sampath_bank scraped 0"));
  });
  it("persists the run's per-bank summaries before disconnecting (spec 082 AC1)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const order: string[] = [];
    const saveMock = vi.fn().mockImplementation(async () => { order.push("save"); });
    const disconnectMock = vi.fn().mockImplementation(async () => { order.push("disconnect"); });

    vi.doMock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: disconnectMock,
      upsertOffers: vi.fn().mockResolvedValue({ inserted: 0, updated: 0, skipped: 0 }),
      expireStaleOffers: vi.fn().mockResolvedValue(0),
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: saveMock,
    }));
    for (const mod of ["combank", "sampath", "hnb", "ntb", "amex", "peoples_bank", "boc", "dfcc"]) {
      vi.doMock(`./scrapers/${mod}`, () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    }

    await import("./run");
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    expect(saveMock).toHaveBeenCalledTimes(1);
    const arg = saveMock.mock.calls[0]![0] as { summaries: unknown[]; startedAt: Date; finishedAt: Date };
    expect(arg.summaries).toHaveLength(8);
    expect(arg.startedAt).toBeInstanceOf(Date);
    expect(arg.finishedAt.getTime()).toBeGreaterThanOrEqual(arg.startedAt.getTime());
    expect(order).toEqual(["save", "disconnect"]);
  });

  it("normalises dates before upsertOffers, records stats, and expires against the full scraped list (spec 084 AC5, AC12, AC15)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const upsertMock = vi.fn().mockResolvedValue({ inserted: 2, updated: 0, skipped: 0 });
    const expireMock = vi.fn().mockResolvedValue(0);
    vi.doMock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: upsertMock,
      expireStaleOffers: expireMock,
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: vi.fn().mockResolvedValue(undefined),
    }));
    const base = {
      bank: "hnb",
      bankDisplayName: "HNB",
      merchant: "Cafe",
      category: "dining",
      offerType: "other",
      sourceUrl: "https://example.com/o",
      scrapedAt: new Date(),
    };
    const hnbOffers = [
      { ...base, title: "Every Tuesday 10% off", description: "Valid every Tuesday" }, // no dates → inferred
      { ...base, title: "Dated", validFrom: new Date("2026-10-01"), validUntil: new Date("2030-10-31") },
      { ...base, title: "Broken", sourceUrl: "not a url" }, // fails OfferInputSchema → skippedInvalid
    ];
    for (const mod of ["combank", "sampath", "ntb", "amex", "peoples_bank", "boc", "dfcc"]) {
      vi.doMock(`./scrapers/${mod}`, () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    }
    vi.doMock("./scrapers/hnb", () => ({ scrape: vi.fn().mockResolvedValue(hnbOffers) }));

    await import("./run");
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    // upsertOffers only receives normalised offers, each with both dates.
    const hnbCall = upsertMock.mock.calls.find((c) => (c[0] as unknown[]).length > 0)!;
    const upserted = hnbCall[0] as Array<{ title: string; validFrom: Date; validUntil: Date; validUntilInferred: boolean; applicableWeekdays?: number[] }>;
    expect(upserted.map((o) => o.title)).toEqual(["Every Tuesday 10% off", "Dated"]);
    for (const o of upserted) {
      expect(o.validFrom).toBeInstanceOf(Date);
      expect(o.validUntil).toBeInstanceOf(Date);
    }
    expect(upserted[0]!.validUntilInferred).toBe(true);
    expect(upserted[0]!.applicableWeekdays).toEqual([2]);

    // Expiry uses the full scraped list, including the invalid one (AC15).
    const hnbExpire = expireMock.mock.calls.find((c) => c[0] === "hnb")!;
    expect((hnbExpire[1] as unknown[]).length).toBe(3);

    const summaryCall = logSpy.mock.calls.find((a) => typeof a[0] === "string" && a[0].includes("summaries"));
    const summary = JSON.parse(summaryCall![0] as string);
    const hnb = summary.summaries.find((s: { bank: string }) => s.bank === "hnb");
    expect(hnb).toMatchObject({
      scraped: 3,
      datesInferred: { validFrom: 1, validUntil: 1 },
      datesFromText: 0,
      skippedInvalid: 1,
      weekdayRules: 1,
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[hnb] dates: inferredFrom=1"));
  });
  it("resolves missing merchant images once per merchant across banks, keeps scraped URLs, and survives resolver errors (spec 086 AC8–AC10)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const resolver = vi.fn(async (_existing: string | undefined, merchant: string) => {
      if (merchant === "Broken Cafe") throw new Error("brandfetch timeout");
      return `https://logos.example.com/${encodeURIComponent(merchant)}.png`;
    });
    vi.doMock("./utils/logo", () => ({ resolveMerchantImage: resolver }));

    const upsertMock = vi.fn().mockResolvedValue({ inserted: 1, updated: 0, skipped: 0 });
    vi.doMock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: upsertMock,
      expireStaleOffers: vi.fn().mockResolvedValue(0),
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: vi.fn().mockResolvedValue(undefined),
    }));
    const offer = (bank: string, merchant: string, title: string, merchantLogoUrl?: string) => ({
      bank,
      bankDisplayName: bank,
      merchant,
      title,
      category: "dining",
      offerType: "other",
      sourceUrl: "https://example.com/o",
      scrapedAt: new Date(),
      validFrom: new Date("2026-10-01"),
      validUntil: new Date("2030-10-31"),
      ...(merchantLogoUrl ? { merchantLogoUrl } : {}),
    });
    const hnbOffers = [
      offer("hnb", "Pizza Hut", "A"),
      offer("hnb", "pizza hut ", "B"),
      offer("hnb", "Scraped Co", "C", "https://bank.example.com/scraped.png"),
      offer("hnb", "Broken Cafe", "D"),
    ];
    const bocOffers = [offer("bank_of_ceylon", "Pizza Hut", "E")];
    for (const mod of ["combank", "sampath", "ntb", "amex", "peoples_bank", "dfcc"]) {
      vi.doMock(`./scrapers/${mod}`, () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    }
    vi.doMock("./scrapers/hnb", () => ({ scrape: vi.fn().mockResolvedValue(hnbOffers) }));
    vi.doMock("./scrapers/boc", () => ({ scrape: vi.fn().mockResolvedValue(bocOffers) }));

    await import("./run");
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    // AC8: one call per distinct merchant across the whole run (Pizza Hut ×3 → 1 call), only for image-less offers.
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver.mock.calls.map((c) => c[1]).sort()).toEqual(["Broken Cafe", "Pizza Hut"]);

    const upserted = upsertMock.mock.calls.flatMap((c) => c[0] as Array<{ title: string; merchantLogoUrl?: string }>);
    const byTitle = Object.fromEntries(upserted.map((o) => [o.title, o.merchantLogoUrl]));
    expect(byTitle.A).toBe("https://logos.example.com/Pizza%20Hut.png");
    expect(byTitle.B).toBe("https://logos.example.com/Pizza%20Hut.png");
    expect(byTitle.E).toBe("https://logos.example.com/Pizza%20Hut.png");
    // AC10: scraped URL never replaced
    expect(byTitle.C).toBe("https://bank.example.com/scraped.png");
    // AC9: resolver throw → saved without image, warning logged, status success
    expect(Object.keys(byTitle)).toContain("D");
    expect(byTitle.D).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Broken Cafe"));

    const summaryCall = logSpy.mock.calls.find((a) => typeof a[0] === "string" && a[0].includes("summaries"));
    const summary = JSON.parse(summaryCall![0] as string);
    expect(summary.summaries.find((s: { bank: string }) => s.bank === "hnb").status).toBe("success");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("copies detail-page stats into RunSummary.detailPages and logs the one-line count (spec 083 AC4)", async () => {
    process.env.MONGODB_URI = "mongodb://localhost:27017/test";

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const saveMock = vi.fn().mockResolvedValue(undefined);

    vi.doMock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
    vi.doMock("./utils/db", () => ({
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      upsertOffers: vi.fn().mockResolvedValue({ inserted: 0, updated: 0, skipped: 0 }),
      expireStaleOffers: vi.fn().mockResolvedValue(0),
      getActiveOfferCountsByBank: vi.fn().mockResolvedValue({}),
      saveCrawlerRun: saveMock,
    }));
    const ntbStats = { attempted: 4, succeeded: 3, failed: 1, viaProxy: 2 };
    vi.doMock("./utils/detailFetch", async () => {
      const actual = await vi.importActual<typeof import("./utils/detailFetch")>("./utils/detailFetch");
      return {
        ...actual,
        getDetailFetchStats: vi.fn((bank: string) => (bank === "nations_trust_bank" ? ntbStats : undefined)),
      };
    });
    for (const mod of ["combank", "sampath", "hnb", "ntb", "amex", "peoples_bank", "boc", "dfcc"]) {
      vi.doMock(`./scrapers/${mod}`, () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    }

    await import("./run");
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    const summaryCall = logSpy.mock.calls.find((a) => typeof a[0] === "string" && a[0].includes("summaries"));
    const summary = JSON.parse(summaryCall![0] as string);
    const ntbEntry = summary.summaries.find((s: { bank: string }) => s.bank === "nations_trust_bank");
    expect(ntbEntry.detailPages).toEqual(ntbStats);
    // Banks that fetched no detail pages carry no detailPages field.
    const hnbEntry = summary.summaries.find((s: { bank: string }) => s.bank === "hnb");
    expect(hnbEntry).not.toHaveProperty("detailPages");

    expect(logSpy).toHaveBeenCalledWith(
      "[nations_trust_bank] detail pages: attempted=4 succeeded=3 failed=1 viaProxy=2"
    );
    // Persisted into the spec 082 crawler-run record as well.
    const saved = saveMock.mock.calls[0][0] as { summaries: Array<{ bank: string; detailPages?: unknown }> };
    expect(saved.summaries.find((s) => s.bank === "nations_trust_bank")?.detailPages).toEqual(ntbStats);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
