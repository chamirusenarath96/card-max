/**
 * Crawler run pipeline — unit tests
 * Spec: specs/features/002-crawler.md (AC6, AC7, AC8)
 *
 * Tests that Promise.allSettled isolation means one failing scraper does not
 * prevent the others from running, and that the JSON summary is logged.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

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

    // sampath, hnb, ntb, amex, peoples_bank, boc each ran their upsert (6 calls)
    expect(upsertMock).toHaveBeenCalledTimes(6);

    // Structured JSON summary was logged to stdout (AC8)
    const summaryCall = logSpy.mock.calls.find(
      (args) => typeof args[0] === "string" && args[0].includes("summaries")
    );
    expect(summaryCall).toBeDefined();
    const summary = JSON.parse(summaryCall![0] as string);
    expect(summary.errors).toBe(1);
    expect(summary.summaries).toHaveLength(7);

    const combankEntry = summary.summaries.find(
      (s: { bank: string }) => s.bank === "commercial_bank"
    );
    const sampathEntry = summary.summaries.find(
      (s: { bank: string }) => s.bank === "sampath_bank"
    );
    expect(combankEntry.status).toBe("error");
    expect(sampathEntry.status).toBe("success");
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
    for (const mod of ["combank", "sampath", "hnb", "ntb", "amex", "peoples_bank", "boc"]) {
      vi.doMock(`./scrapers/${mod}`, () => ({ scrape: vi.fn().mockResolvedValue([]) }));
    }

    await import("./run");
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 5000 });

    expect(saveMock).toHaveBeenCalledTimes(1);
    const arg = saveMock.mock.calls[0]![0] as { summaries: unknown[]; startedAt: Date; finishedAt: Date };
    expect(arg.summaries).toHaveLength(7);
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
    for (const mod of ["combank", "sampath", "ntb", "amex", "peoples_bank", "boc"]) {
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
});
