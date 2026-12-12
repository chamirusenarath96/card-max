/**
 * Unit tests for scripts/migrate-084-offer-dates.ts
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC14)
 *
 * Mocks connectDb/disconnectDb and OfferModel — no real MongoDB connection.
 * TODO: integration test needs real DB
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

const { mockConnectDb, mockDisconnectDb, mockCountDocuments, mockFind, mockBulkWrite, mockLean } = vi.hoisted(() => {
  const mockLean = vi.fn().mockResolvedValue([]);
  const mockSelect = vi.fn(() => ({ lean: mockLean }));
  const mockFind = vi.fn(() => ({ select: mockSelect }));
  return {
    mockConnectDb: vi.fn().mockResolvedValue(undefined),
    mockDisconnectDb: vi.fn().mockResolvedValue(undefined),
    mockCountDocuments: vi.fn().mockResolvedValue(0),
    mockFind,
    mockBulkWrite: vi.fn(),
    mockLean,
  };
});

vi.mock("../crawler/utils/db", () => ({ connectDb: mockConnectDb, disconnectDb: mockDisconnectDb }));
vi.mock("../src/lib/models/offer.model", () => ({
  OfferModel: { countDocuments: mockCountDocuments, find: mockFind, bulkWrite: mockBulkWrite },
}));

import { main, planOfferDates, type StoredOffer } from "./migrate-084-offer-dates";

const NOW = new Date("2026-12-12T03:00:00Z");
const d = (iso: string) => new Date(`${iso}T00:00:00Z`);

function doc(overrides: Partial<StoredOffer> = {}): StoredOffer {
  return {
    _id: "id1",
    bank: "hnb",
    title: "20% off",
    isExpired: false,
    createdAt: new Date("2026-11-02T10:15:00Z"),
    updatedAt: new Date("2026-12-11T01:00:00Z"),
    ...overrides,
  };
}

describe("planOfferDates", () => {
  it("fills missing dates from text first", () => {
    const plan = planOfferDates(doc({ description: "Valid from 1st December 2026 to 31st January 2027" }), NOW)!;
    expect(plan.$set).toMatchObject({ validFrom: d("2026-12-01"), validUntil: d("2027-01-31") });
    expect(plan.$set.validFromInferred).toBeUndefined();
    expect(plan.counts.fromText).toBe(1);
  });

  it("fallback: validFrom = createdAt (first-seen), validUntil = now + 7 days for active offers", () => {
    const plan = planOfferDates(doc(), NOW)!;
    expect(plan.$set).toEqual({
      validFrom: d("2026-11-02"),
      validFromInferred: true,
      validUntil: d("2026-12-19"),
      validUntilInferred: true,
    });
  });

  it("fallback: validUntil = updatedAt (last-seen) for expired offers", () => {
    const plan = planOfferDates(doc({ isExpired: true, updatedAt: new Date("2026-11-20T08:00:00Z") }), NOW)!;
    expect(plan.$set.validUntil).toEqual(d("2026-11-20"));
    expect(plan.$set.validUntilInferred).toBe(true);
  });

  it("never overwrites stored dates", () => {
    const plan = planOfferDates(
      doc({ validFrom: d("2026-10-01"), description: "from 5 Nov to 30 Nov 2026" }),
      NOW,
    )!;
    expect(plan.$set.validFrom).toBeUndefined();
    expect(plan.$set.validUntil).toEqual(d("2026-11-30"));
  });

  it("sets applicableWeekdays/applicableDates for a weekday rule", () => {
    const plan = planOfferDates(
      doc({ description: "Every Tuesday", validFrom: d("2026-12-01"), validUntil: d("2026-12-31") }),
      NOW,
    )!;
    expect(plan.$set).toEqual({
      applicableWeekdays: [2],
      applicableDates: ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22", "2026-12-29"],
    });
  });

  it("returns null when nothing changes (idempotent re-run)", () => {
    const migrated = doc({
      description: "Every Tuesday",
      validFrom: d("2026-12-01"),
      validUntil: d("2026-12-31"),
      applicableWeekdays: [2],
      applicableDates: ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22", "2026-12-29"],
    });
    expect(planOfferDates(migrated, NOW)).toBeNull();
    expect(planOfferDates(doc({ validFrom: d("2026-12-01"), validUntil: d("2026-12-31") }), NOW)).toBeNull();
  });

  it("leaves an enrichment-written applicableDates alone when the text has no rule", () => {
    const plan = planOfferDates(
      doc({ validFrom: d("2026-12-01"), validUntil: d("2026-12-31"), applicableDates: ["2026-12-05"] }),
      NOW,
    );
    expect(plan).toBeNull();
  });

  it("throws for a stored window that is inverted", () => {
    expect(() => planOfferDates(doc({ validFrom: d("2026-12-20"), validUntil: d("2026-12-01") }), NOW)).toThrow();
  });
});

describe("migrate-084-offer-dates main()", () => {
  const originalUri = process.env.MONGODB_URI;
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://test-uri";
    mockBulkWrite.mockReset().mockResolvedValue({ modifiedCount: 2 });
    mockLean.mockReset().mockResolvedValue([]);
    mockCountDocuments.mockReset().mockResolvedValue(0);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "table").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterAll(() => {
    process.env.MONGODB_URI = originalUri;
    vi.restoreAllMocks();
  });

  const DOCS = [
    doc({ _id: "a" }),
    doc({ _id: "b", bank: "boc", description: "Valid till 31st December 2026" }),
    doc({ _id: "c", validFrom: d("2026-12-20"), validUntil: d("2026-12-01") }), // skipped
  ];

  it("--dry-run reports per-bank counts and writes nothing", async () => {
    mockLean.mockResolvedValueOnce(DOCS);
    await main(["--dry-run"], NOW);
    expect(mockBulkWrite).not.toHaveBeenCalled();
    expect(console.table).toHaveBeenCalledWith({
      hnb: { total: 1, fromText: 0, inferredFrom: 1, inferredUntil: 1, weekdayRules: 0, skipped: 1 },
      boc: { total: 1, fromText: 1, inferredFrom: 1, inferredUntil: 0, weekdayRules: 0, skipped: 0 },
    });
    expect(mockDisconnectDb).toHaveBeenCalled();
  });

  it("real run backfills via bulkWrite and reports remaining missing dates", async () => {
    mockLean.mockResolvedValueOnce(DOCS);
    await main([], NOW);
    expect(mockBulkWrite).toHaveBeenCalledTimes(1);
    const ops = mockBulkWrite.mock.calls[0]![0] as Array<{ updateOne: { filter: { _id: string } } }>;
    expect(ops.map((o) => o.updateOne.filter._id)).toEqual(["a", "b"]);
    expect(mockCountDocuments).toHaveBeenCalledWith({ $or: [{ validFrom: null }, { validUntil: null }] });
  });

  it("is a no-op when every offer is already migrated", async () => {
    mockLean.mockResolvedValueOnce([doc({ validFrom: d("2026-12-01"), validUntil: d("2026-12-31") })]);
    await main([], NOW);
    expect(mockBulkWrite).not.toHaveBeenCalled();
  });
});
