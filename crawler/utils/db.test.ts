/**
 * Crawler DB utilities — unit tests
 * Spec: specs/features/002-crawler.md (AC3, AC4, AC5)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { OfferInput } from "../../specs/data/offer.schema";

const { mockFindOneAndUpdate, mockUpdateMany, mockFindOne, mockAggregate, mockCreateRun } = vi.hoisted(() => ({
  mockCreateRun: vi.fn(),
  mockFindOneAndUpdate: vi.fn(),
  mockUpdateMany: vi.fn(),
  mockFindOne: vi.fn(),
  mockAggregate: vi.fn(),
}));

vi.mock("../../src/lib/models/offer.model", () => ({
  OfferModel: {
    findOneAndUpdate: mockFindOneAndUpdate,
    updateMany: mockUpdateMany,
    findOne: mockFindOne,
    aggregate: mockAggregate,
  },
}));

vi.mock("../../src/lib/models/crawlerRun.model", () => ({
  CrawlerRunModel: { create: mockCreateRun },
}));

// mongoose mock is needed so db.ts can import it without errors
vi.mock("mongoose", () => ({
  default: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    connection: { db: { databaseName: "test" } },
  },
}));

import { upsertOffers, expireStaleOffers, getActiveOfferCountsByBank, buildCrawlerRunRecord, saveCrawlerRun, buildOfferUpdate } from "./db";

const MOCK_OFFER: OfferInput = {
  bank: "sampath_bank",
  bankDisplayName: "Sampath Bank",
  title: "Test Dining Offer",
  merchant: "Test Restaurant",
  category: "dining",
  offerType: "percentage",
  discountPercentage: 15,
  discountLabel: "15% off",
  sourceUrl: "https://www.sampath.lk/sampath-cards/credit-card-offer",
  scrapedAt: new Date("2026-04-18"),
  validFrom: new Date("2026-04-01"),
  validUntil: new Date("2026-04-30"),
};

describe("upsertOffers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no existing document found — treated as a brand new offer.
    mockFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
  });

  it("counts as inserted when createdAt ≈ updatedAt (AC3)", async () => {
    const now = new Date();
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: now, updatedAt: now });

    const result = await upsertOffers([MOCK_OFFER]);

    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("counts as updated when createdAt is much earlier than updatedAt (AC4)", async () => {
    const createdAt = new Date("2026-01-01");
    const updatedAt = new Date("2026-04-18");
    mockFindOneAndUpdate.mockResolvedValue({ createdAt, updatedAt });

    const result = await upsertOffers([MOCK_OFFER]);

    expect(result.inserted).toBe(0);
    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(0);
  });

  it("upserts with the correct filter key (bank + merchant + title)", async () => {
    const now = new Date();
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: now, updatedAt: now });

    await upsertOffers([MOCK_OFFER]);

    const [filter] = mockFindOneAndUpdate.mock.calls[0];
    expect(filter.bank).toBe("sampath_bank");
    expect(filter.merchant).toBeDefined();
    expect(filter.title).toBeDefined();
  });

  it("skips an offer and increments skipped when DB throws", async () => {
    mockFindOneAndUpdate.mockRejectedValue(new Error("DB write error"));

    const result = await upsertOffers([MOCK_OFFER]);

    expect(result.inserted).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it("returns zero counts for an empty offers array", async () => {
    const result = await upsertOffers([]);

    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ inserted: 0, updated: 0, skipped: 0 });
  });

  it("marks enrichmentStatus pending for a brand new offer (spec 044)", async () => {
    mockFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date(), updatedAt: new Date() });

    await upsertOffers([MOCK_OFFER]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBe("pending");
  });

  it("marks enrichmentStatus pending when an enrichment-relevant field changed", async () => {
    mockFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          title: MOCK_OFFER.title,
          description: "Old description",
          merchant: MOCK_OFFER.merchant,
          category: MOCK_OFFER.category,
          validFrom: undefined,
          validUntil: undefined,
        }),
    });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date("2026-01-01"), updatedAt: new Date() });

    await upsertOffers([{ ...MOCK_OFFER, description: "New description" }]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBe("pending");
  });

  // Spec 090 AC12 — mock-based approximation of the re-scrape wave.
  // TODO: integration test needs real DB
  it("marks enrichmentStatus pending when only the description grows past the old 300-char cap (spec 090)", async () => {
    const oldTruncated = "a".repeat(300);
    mockFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          title: MOCK_OFFER.title,
          description: oldTruncated,
          merchant: MOCK_OFFER.merchant,
          category: MOCK_OFFER.category,
          validFrom: MOCK_OFFER.validFrom,
          validUntil: MOCK_OFFER.validUntil,
        }),
    });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date("2026-01-01"), updatedAt: new Date() });

    await upsertOffers([{ ...MOCK_OFFER, description: `${oldTruncated} and the rest.\n\n• Term one\n• Term two` }]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBe("pending");
  });

  it("does not set enrichmentStatus when nothing enrichment-relevant changed", async () => {
    mockFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          title: MOCK_OFFER.title,
          description: undefined,
          merchant: MOCK_OFFER.merchant,
          category: MOCK_OFFER.category,
          validFrom: MOCK_OFFER.validFrom,
          validUntil: MOCK_OFFER.validUntil,
        }),
    });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date("2026-01-01"), updatedAt: new Date() });

    await upsertOffers([MOCK_OFFER]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBeUndefined();
  });

  it("fails open to enrichmentStatus pending when the existing-document lookup errors", async () => {
    mockFindOne.mockReturnValue({ lean: () => Promise.reject(new Error("read error")) });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date(), updatedAt: new Date() });

    await upsertOffers([MOCK_OFFER]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBe("pending");
  });
});

describe("expireStaleOffers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("marks stale offers as expired and returns count (AC5)", async () => {
    mockUpdateMany.mockResolvedValue({ modifiedCount: 3 });

    const expired = await expireStaleOffers("sampath_bank", [MOCK_OFFER]);

    expect(expired).toBe(3);
    expect(mockUpdateMany).toHaveBeenCalledWith(
      {
        bank: "sampath_bank",
        title: { $nin: ["Test Dining Offer"] },
        isExpired: false,
      },
      { $set: { isExpired: true } }
    );
  });

  it("excludes active offer titles from the expiry filter", async () => {
    mockUpdateMany.mockResolvedValue({ modifiedCount: 0 });
    const secondOffer: OfferInput = { ...MOCK_OFFER, title: "Another Offer" };

    await expireStaleOffers("sampath_bank", [MOCK_OFFER, secondOffer]);

    const [filter] = mockUpdateMany.mock.calls[0];
    expect(filter.title.$nin).toContain("Test Dining Offer");
    expect(filter.title.$nin).toContain("Another Offer");
  });

  it("expires all offers when active list is empty", async () => {
    mockUpdateMany.mockResolvedValue({ modifiedCount: 5 });

    const expired = await expireStaleOffers("sampath_bank", []);

    expect(expired).toBe(5);
    const [filter] = mockUpdateMany.mock.calls[0];
    expect(filter.title.$nin).toHaveLength(0);
  });
});

describe("getActiveOfferCountsByBank", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns correct per-bank counts from a mocked aggregate result (AC2, AC3)", async () => {
    mockAggregate.mockResolvedValue([
      { _id: "sampath_bank", count: 12 },
      { _id: "hnb", count: 3 },
    ]);

    const counts = await getActiveOfferCountsByBank();

    expect(counts).toEqual({ sampath_bank: 12, hnb: 3 });
    expect(mockAggregate).toHaveBeenCalledWith([
      { $match: { isExpired: false } },
      { $group: { _id: "$bank", count: { $sum: 1 } } },
    ]);
  });

  it("returns an empty object when there are no active offers", async () => {
    mockAggregate.mockResolvedValue([]);

    const counts = await getActiveOfferCountsByBank();

    expect(counts).toEqual({});
  });
});

describe("crawler run history (spec 082)", () => {
  const startedAt = new Date("2026-10-26T20:30:00Z");
  const finishedAt = new Date("2026-10-26T20:35:00Z");
  const summaries = [
    { bank: "sampath_bank", status: "success" as const, scraped: 133, inserted: 5, updated: 128, expired: 2, durationMs: 1000 },
    { bank: "hnb", status: "success" as const, scraped: 18, inserted: 0, updated: 18, expired: 0, durationMs: 500 },
    { bank: "commercial_bank", status: "error" as const, error: "boom", durationMs: 10 },
  ];
  const failures = [{ bank: "commercial_bank", kind: "error", detail: "boom" }];

  beforeEach(() => vi.clearAllMocks());

  it("buildCrawlerRunRecord reads GitHub run id/number and sums totals (TC1)", () => {
    const rec = buildCrawlerRunRecord({
      startedAt, finishedAt, summaries, failures,
      env: { GITHUB_RUN_ID: "40294448079", GITHUB_RUN_NUMBER: "214" } as unknown as NodeJS.ProcessEnv,
    });
    expect(rec.githubRunId).toBe(40294448079);
    expect(rec.githubRunNumber).toBe(214);
    expect(rec.totals).toMatchObject({ scraped: 151, inserted: 5, updated: 146, expired: 2, errors: 1 });
    expect(rec.summaries).toHaveLength(3);
    expect(rec.failures).toEqual(failures);
  });

  it("buildCrawlerRunRecord leaves run id/number undefined outside GitHub Actions (TC2)", () => {
    const rec = buildCrawlerRunRecord({ startedAt, finishedAt, summaries: [], failures: [], env: {} as unknown as NodeJS.ProcessEnv });
    expect(rec.githubRunId).toBeUndefined();
    expect(rec.githubRunNumber).toBeUndefined();
    expect(rec.totals.scraped).toBe(0);
  });

  it("saveCrawlerRun writes one CrawlerRun document", async () => {
    mockCreateRun.mockResolvedValue({});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await saveCrawlerRun({ startedAt, finishedAt, summaries, failures });
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
    expect(mockCreateRun.mock.calls[0]![0].totals.scraped).toBe(151);
  });

  it("saveCrawlerRun swallows DB errors and logs a warning (TC3, AC2)", async () => {
    mockCreateRun.mockRejectedValue(new Error("db down"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(saveCrawlerRun({ startedAt, finishedAt, summaries, failures })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to save crawler run"), "db down");
    warnSpy.mockRestore();
  });
});

describe("spec 084 — inferred dates and weekday fields on upsert", () => {
  const today = new Date("2026-10-15T00:00:00Z");
  const inferred: OfferInput = {
    ...MOCK_OFFER,
    validFrom: today,
    validFromInferred: true,
    validUntil: new Date("2026-10-22T00:00:00Z"),
    validUntilInferred: true,
  };
  const storedInferred = {
    title: MOCK_OFFER.title,
    description: undefined,
    merchant: MOCK_OFFER.merchant,
    category: MOCK_OFFER.category,
    validFrom: new Date("2026-09-01T00:00:00Z"), // first seen weeks ago
    validFromInferred: true,
    validUntil: new Date("2026-10-21T00:00:00Z"), // yesterday's rolled value
    validUntilInferred: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("writes an inferred validFrom via $setOnInsert only, so first-seen is kept on re-upsert (AC11)", async () => {
    mockFindOne.mockReturnValue({ lean: () => Promise.resolve(storedInferred) });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date("2026-09-01"), updatedAt: new Date() });

    await upsertOffers([inferred]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.validFrom).toBeUndefined();
    expect(update.$set.validFromInferred).toBeUndefined();
    expect(update.$setOnInsert.validFrom).toEqual(today);
    expect(update.$setOnInsert.validFromInferred).toBe(true);
    // the rolling validUntil is re-computed every crawl
    expect(update.$set.validUntil).toEqual(inferred.validUntil);
    expect(update.$set.validUntilInferred).toBe(true);
  });

  it("$sets a bank-provided validFrom and clears the inferred flag", () => {
    const update = buildOfferUpdate({ ...MOCK_OFFER, validFromInferred: false }, null, today);
    expect(update.$set.validFrom).toEqual(MOCK_OFFER.validFrom);
    expect(update.$set.validFromInferred).toBe(false);
    expect(update.$setOnInsert.validFrom).toBeUndefined();
  });

  it("rolled inferred validUntil / re-expanded applicableDates don't trigger re-enrichment (AC8)", async () => {
    mockFindOne.mockReturnValue({
      lean: () => Promise.resolve({ ...storedInferred, applicableWeekdays: [2] }),
    });
    mockFindOneAndUpdate.mockResolvedValue({ createdAt: new Date("2026-09-01"), updatedAt: new Date() });

    await upsertOffers([{ ...inferred, applicableWeekdays: [2], applicableDates: ["2026-10-20"] }]);

    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update.$set.enrichmentStatus).toBeUndefined();
    expect(update.$set.applicableWeekdays).toEqual([2]);
    expect(update.$set.applicableDates).toEqual(["2026-10-20"]);
  });

  it("a real validUntil change still re-queues enrichment", () => {
    const update = buildOfferUpdate(
      { ...inferred, validUntil: new Date("2026-12-31T00:00:00Z"), validUntilInferred: false },
      storedInferred,
      today,
    );
    expect(update.$set.enrichmentStatus).toBe("pending");
  });

  it("keeps an enrichment-written applicableDates when text is unchanged and the crawler found no rule", () => {
    const update = buildOfferUpdate(inferred, storedInferred, today);
    expect(update.$unset).toBeUndefined();
  });

  it("unsets crawler-written weekday fields when the rule disappears", () => {
    const update = buildOfferUpdate(inferred, { ...storedInferred, applicableWeekdays: [2] }, today);
    expect(update.$unset).toEqual({ applicableWeekdays: "", applicableDates: "" });
  });

  it("buildCrawlerRunRecord totals include datesInferred and skippedInvalid (AC12)", () => {
    const rec = buildCrawlerRunRecord({
      startedAt: today,
      finishedAt: today,
      failures: [],
      env: {} as unknown as NodeJS.ProcessEnv,
      summaries: [
        { bank: "hnb", status: "success", scraped: 5, datesInferred: { validFrom: 3, validUntil: 2 }, skippedInvalid: 1 },
        { bank: "boc", status: "success", scraped: 2, datesInferred: { validFrom: 1, validUntil: 0 } },
        { bank: "amex_ntb", status: "error", error: "boom" },
      ],
    });
    expect(rec.totals.datesInferred).toBe(6);
    expect(rec.totals.skippedInvalid).toBe(1);
  });
});
