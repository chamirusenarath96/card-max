/**
 * Offer schema — spec 084 strict date policy
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC9)
 */
import { describe, it, expect } from "vitest";
import {
  OfferSchema,
  OfferInputSchema,
  ScrapedOfferSchema,
  SortSchema,
  OfferQuerySchema,
  BankSchema,
  BANK_METADATA,
} from "./offer.schema";

const base = {
  bank: "hnb",
  bankDisplayName: "HNB",
  title: "20% off",
  merchant: "Cafe",
  category: "dining",
  sourceUrl: "https://example.com/o",
  scrapedAt: "2026-10-01T00:00:00Z",
};
const dated = { ...base, validFrom: "2026-10-01", validUntil: "2026-10-31" };

describe("offer schema (spec 084)", () => {
  it("OfferSchema and OfferInputSchema reject an offer without validFrom/validUntil", () => {
    expect(OfferSchema.safeParse(base).success).toBe(false);
    expect(OfferInputSchema.safeParse(base).success).toBe(false);
    expect(OfferInputSchema.safeParse({ ...base, validFrom: "2026-10-01" }).success).toBe(false);
    expect(OfferInputSchema.safeParse({ ...base, validUntil: "2026-10-31" }).success).toBe(false);
  });

  it("OfferInputSchema accepts an offer with both dates", () => {
    expect(OfferInputSchema.safeParse(dated).success).toBe(true);
  });

  it("ScrapedOfferSchema accepts an offer without dates", () => {
    expect(ScrapedOfferSchema.safeParse(base).success).toBe(true);
  });

  it("validates applicableWeekdays (1–6 entries, 0–6) and applicableDates (YYYY-MM-DD)", () => {
    expect(OfferInputSchema.safeParse({ ...dated, applicableWeekdays: [2] }).success).toBe(true);
    expect(OfferInputSchema.safeParse({ ...dated, applicableWeekdays: [] }).success).toBe(false);
    expect(OfferInputSchema.safeParse({ ...dated, applicableWeekdays: [0, 1, 2, 3, 4, 5, 6] }).success).toBe(false);
    expect(OfferInputSchema.safeParse({ ...dated, applicableWeekdays: [7] }).success).toBe(false);
    expect(OfferInputSchema.safeParse({ ...dated, applicableDates: ["2026-10-06"] }).success).toBe(true);
    expect(OfferInputSchema.safeParse({ ...dated, applicableDates: ["6 Oct"] }).success).toBe(false);
  });

  it("accepts the inferred flags", () => {
    const r = OfferInputSchema.safeParse({ ...dated, validFromInferred: true, validUntilInferred: false });
    expect(r.success && r.data.validFromInferred).toBe(true);
  });
});

describe("sort schema (spec 097)", () => {
  it("AC1 — SortSchema accepts latest, expiringSoon and discountDesc", () => {
    for (const v of ["latest", "expiringSoon", "discountDesc"]) {
      expect(SortSchema.safeParse(v).success).toBe(true);
    }
  });

  it("AC1 — OfferQuerySchema parses sort=discountDesc", () => {
    const parsed = OfferQuerySchema.parse({ sort: "discountDesc" });
    expect(parsed.sort).toBe("discountDesc");
  });

  it("OfferQuerySchema still defaults sort to latest", () => {
    expect(OfferQuerySchema.parse({}).sort).toBe("latest");
  });

  it("AC7 — unknown sort values are rejected", () => {
    expect(SortSchema.safeParse("invalidValue").success).toBe(false);
    expect(SortSchema.safeParse("discountAsc").success).toBe(false);
    expect(OfferQuerySchema.safeParse({ sort: "invalidValue" }).success).toBe(false);
  });
});

describe("bank schema (spec 091)", () => {
  it("AC2 — BankSchema accepts dfcc_bank and BANK_METADATA names it DFCC Bank", () => {
    expect(BankSchema.safeParse("dfcc_bank").success).toBe(true);
    expect(BANK_METADATA.dfcc_bank).toEqual({
      displayName: "DFCC Bank",
      color: "#E62222",
      website: "https://www.dfcc.lk",
    });
  });

  it("AC2 — OfferQuerySchema accepts bank=dfcc_bank", () => {
    expect(OfferQuerySchema.parse({ bank: "dfcc_bank" }).bank).toEqual(["dfcc_bank"]);
  });

  it("every bank has metadata", () => {
    for (const bank of BankSchema.options) {
      expect(BANK_METADATA[bank].displayName.length).toBeGreaterThan(0);
    }
  });
});
