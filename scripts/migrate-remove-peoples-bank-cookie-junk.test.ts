/**
 * Unit tests for scripts/migrate-remove-peoples-bank-cookie-junk.ts (spec 102)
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

describe("migrate-remove-peoples-bank-cookie-junk", () => {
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

  it("AC7: deletes the cookie banner and General Merchants peoples_bank docs", async () => {
    mockCountDocuments.mockResolvedValueOnce(2);
    mockLean.mockResolvedValueOnce([
      { bank: "peoples_bank", merchant: "Your Privacy is Important to Us", title: "Your Privacy is Important to Us" },
      { bank: "peoples_bank", merchant: "General Merchants", title: "General Merchants" },
    ]);
    mockDeleteMany.mockResolvedValueOnce({ deletedCount: 2 });

    const { main } = await import("./migrate-remove-peoples-bank-cookie-junk");
    await main();

    const filter = mockCountDocuments.mock.calls[0]?.[0];
    expect(filter.bank).toBe("peoples_bank");
    const merchantRes: RegExp[] = filter.$or[0].merchant.$in;
    expect(merchantRes.some((re) => re.test("your privacy is important to us"))).toBe(true);
    expect(merchantRes.some((re) => re.test("General Merchants"))).toBe(true);
    // exact match only — a real merchant containing the words survives
    expect(merchantRes.some((re) => re.test("General Merchants Hardware 10% off"))).toBe(false);
    const descRe: RegExp = filter.$or[1].description;
    expect(descRe.test("We use cookies to enhance your browsing experience")).toBe(true);
    expect(descRe.test("Free cookies with every latte")).toBe(false);

    expect(mockDeleteMany).toHaveBeenCalledWith(filter);
    expect(mockDisconnectDb).toHaveBeenCalled();
  });

  it("is a no-op when 0 documents match — idempotency", async () => {
    mockCountDocuments.mockResolvedValueOnce(0);

    const { main } = await import("./migrate-remove-peoples-bank-cookie-junk");
    await main();

    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(mockDisconnectDb).toHaveBeenCalled();
  });
});
