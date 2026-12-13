/**
 * Unit tests for scripts/migrate-remove-peoples-bank-nav-junk.ts (issue #232)
 *
 * Mocks connectDb/disconnectDb and OfferModel so no real MongoDB connection
 * is made, then calls the exported main() directly and asserts on the
 * countDocuments/find/deleteMany calls.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

const { mockConnectDb, mockDisconnectDb, mockCountDocuments, mockFind, mockDeleteMany, mockLean } =
  vi.hoisted(() => {
    const mockLean = vi.fn().mockResolvedValue([]);
    const mockSelect = vi.fn(() => ({ lean: mockLean }));
    const mockLimit = vi.fn(() => ({ select: mockSelect }));
    const mockFind = vi.fn(() => ({ limit: mockLimit }));
    return {
      mockConnectDb: vi.fn().mockResolvedValue(undefined),
      mockDisconnectDb: vi.fn().mockResolvedValue(undefined),
      mockCountDocuments: vi.fn(),
      mockFind,
      mockDeleteMany: vi.fn(),
      mockLean,
    };
  });

vi.mock("../crawler/utils/db", () => ({
  connectDb: mockConnectDb,
  disconnectDb: mockDisconnectDb,
}));

vi.mock("../src/lib/models/offer.model", () => ({
  OfferModel: {
    countDocuments: mockCountDocuments,
    find: mockFind,
    deleteMany: mockDeleteMany,
  },
}));

describe("migrate-remove-peoples-bank-nav-junk", () => {
  const originalUri = process.env.MONGODB_URI;

  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://test-uri";
    mockCountDocuments.mockReset();
    mockDeleteMany.mockReset();
    mockLean.mockReset().mockResolvedValue([]);
    mockConnectDb.mockClear();
    mockDisconnectDb.mockClear();
  });

  afterAll(() => {
    process.env.MONGODB_URI = originalUri;
  });

  it("deletes peoples_bank offers whose merchant matches a known nav heading", async () => {
    mockCountDocuments.mockResolvedValueOnce(3);
    mockLean.mockResolvedValueOnce([
      { bank: "peoples_bank", merchant: "Treasury Information", title: "Treasury Information" },
      { bank: "peoples_bank", merchant: "Foreign Exchange", title: "Foreign Exchange" },
      { bank: "peoples_bank", merchant: "Cards", title: "Cards" },
    ]);
    mockDeleteMany.mockResolvedValueOnce({ deletedCount: 3 });

    const { main } = await import("./migrate-remove-peoples-bank-nav-junk");
    await main();

    expect(mockConnectDb).toHaveBeenCalledWith("mongodb://test-uri");

    const filterArg = mockCountDocuments.mock.calls[0]?.[0];
    expect(filterArg.bank).toBe("peoples_bank");
    expect(filterArg.merchant.$in).toEqual(
      expect.arrayContaining([expect.any(RegExp)]),
    );
    // One of the patterns must match "Treasury Information" case-insensitively
    expect(
      filterArg.merchant.$in.some((re: RegExp) => re.test("treasury information")),
    ).toBe(true);
    // And must not match a merchant that merely contains a nav term as a substring
    expect(
      filterArg.merchant.$in.some((re: RegExp) => re.test("Treasury Information Desk")),
    ).toBe(false);

    expect(mockDeleteMany).toHaveBeenCalledWith(filterArg);
    expect(mockDisconnectDb).toHaveBeenCalled();
  });

  it("is a no-op when 0 documents match (already applied/cleaned) — idempotency", async () => {
    mockCountDocuments.mockResolvedValueOnce(0);

    const { main } = await import("./migrate-remove-peoples-bank-nav-junk");
    await main();

    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(mockDisconnectDb).toHaveBeenCalled();
  });
});
