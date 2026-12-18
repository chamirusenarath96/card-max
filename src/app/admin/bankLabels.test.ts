/**
 * Admin bank labels/colours — unit tests
 * Spec: specs/features/091-dfcc-bank-scraper.md (AC13)
 */
import { describe, it, expect } from "vitest";
import { BankSchema } from "../../../specs/data/offer.schema";
import { ADMIN_BANK_LABELS, ADMIN_BANKS, BANK_CHART_COLORS, BANK_SHORT_LABELS } from "./bankLabels";

describe("admin bank labels", () => {
  it("covers every bank in BankSchema", () => {
    const banks = [...BankSchema.options].sort();
    expect(Object.keys(ADMIN_BANK_LABELS).sort()).toEqual(banks);
    expect(Object.keys(BANK_CHART_COLORS).sort()).toEqual(banks);
    expect(Object.keys(BANK_SHORT_LABELS).sort()).toEqual(banks);
    expect([...ADMIN_BANKS].sort()).toEqual(banks);
  });

  it("labels DFCC Bank with its own colour and short name (AC13)", () => {
    expect(ADMIN_BANK_LABELS.dfcc_bank).toBe("DFCC Bank");
    expect(BANK_SHORT_LABELS.dfcc_bank).toBe("DFCC");
    expect(BANK_CHART_COLORS.dfcc_bank).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("gives every bank a distinct chart colour", () => {
    const colours = Object.values(BANK_CHART_COLORS);
    expect(new Set(colours).size).toBe(colours.length);
  });
});
