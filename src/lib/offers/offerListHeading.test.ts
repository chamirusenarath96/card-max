import { describe, it, expect } from "vitest";
import { BANK_METADATA, BankSchema } from "../../../specs/data/offer.schema";
import { bankDisplayName, offerListHeading } from "./offerListHeading";

describe("offerListHeading (spec 096)", () => {
  it("names People's Bank when it is the only selected bank (regression for #227)", () => {
    expect(offerListHeading({ banks: ["peoples_bank"], hasActiveFilters: true })).toBe(
      "People's Bank Offers",
    );
  });

  it("names every bank in BankSchema from BANK_METADATA (no bank falls back to a generic label)", () => {
    for (const bank of BankSchema.options) {
      expect(offerListHeading({ banks: [bank], hasActiveFilters: true })).toBe(
        `${BANK_METADATA[bank].displayName} Offers`,
      );
    }
  });

  it("names DFCC Bank when it is the only selected bank (spec 091 AC12)", () => {
    expect(offerListHeading({ banks: ["dfcc_bank"], hasActiveFilters: true })).toBe("DFCC Bank Offers");
  });

  it("shows 'Filtered Offers' when more than one bank is selected", () => {
    expect(
      offerListHeading({ banks: ["peoples_bank", "hnb"], hasActiveFilters: true }),
    ).toBe("Filtered Offers");
  });

  it("shows 'Filtered Offers' for an unknown bank value instead of a fake bank name", () => {
    expect(offerListHeading({ banks: ["peoples'bank"], hasActiveFilters: true })).toBe(
      "Filtered Offers",
    );
  });

  it("shows 'All Offers' with no filters", () => {
    expect(offerListHeading({ banks: [], hasActiveFilters: false })).toBe("All Offers");
  });

  it("shows 'Filtered Offers' for non-bank filters", () => {
    expect(offerListHeading({ banks: [], hasActiveFilters: true })).toBe("Filtered Offers");
  });

  it("search query takes precedence over the bank name", () => {
    expect(
      offerListHeading({ q: "pizza", banks: ["peoples_bank"], hasActiveFilters: true }),
    ).toBe('Results for "pizza"');
  });

  it("bankDisplayName returns undefined for unknown values", () => {
    expect(bankDisplayName("peoples_bank")).toBe("People's Bank");
    expect(bankDisplayName("not_a_bank")).toBeUndefined();
  });
});
