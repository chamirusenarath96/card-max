/**
 * offer-card-shared — unit tests for the spec 084 helpers
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC20, AC21)
 */
import { describe, it, expect } from "vitest";
import {
  formatWeekdayRule,
  formatOfferValidity,
  formatWeekdayValidity,
  getExpiryInfo,
} from "./offer-card-shared";

describe("formatWeekdayRule", () => {
  it.each([
    [[2], "Every Tuesday"],
    [[0, 6], "Weekends"],
    [[1, 2, 3, 4, 5], "Weekdays"],
    [[1, 2, 3, 4], "Mon–Thu"],
    [[0, 5, 6], "Fri–Sun"],
    [[1, 3], "Mon & Wed"],
    [[1, 3, 5], "Mon, Wed & Fri"],
    [[5, 6], "Fri & Sat"],
  ])("%j → %s", (days, expected) => {
    expect(formatWeekdayRule(days)).toBe(expected);
  });

  it("returns null for no rule, empty or all seven days", () => {
    expect(formatWeekdayRule(undefined)).toBeNull();
    expect(formatWeekdayRule([])).toBeNull();
    expect(formatWeekdayRule([0, 1, 2, 3, 4, 5, 6])).toBeNull();
  });
});

describe("formatOfferValidity", () => {
  const from = new Date(2026, 7, 1);
  const until = new Date(2026, 7, 21);

  it("formats real dates as before", () => {
    expect(formatOfferValidity({ validFrom: from, validUntil: until })).toBe("1 Aug – 21 Aug 2026");
  });

  it("omits an inferred validFrom", () => {
    expect(formatOfferValidity({ validFrom: from, validFromInferred: true, validUntil: until })).toBe("Until 21 Aug 2026");
  });

  it("shows 'Ongoing' for an inferred validUntil", () => {
    expect(formatOfferValidity({ validFrom: from, validUntil: until, validUntilInferred: true })).toBe(
      "From 1 Aug 2026 · Ongoing",
    );
    expect(
      formatOfferValidity({ validFrom: from, validFromInferred: true, validUntil: until, validUntilInferred: true }),
    ).toBe("Ongoing");
  });
});

describe("formatWeekdayValidity", () => {
  it("combines the rule with the validity text", () => {
    expect(
      formatWeekdayValidity({
        validFrom: new Date(2026, 9, 1),
        validFromInferred: true,
        validUntil: new Date(2026, 9, 31),
        applicableWeekdays: [2],
      }),
    ).toBe("Every Tuesday · until 31 Oct 2026");
    expect(
      formatWeekdayValidity({ validFrom: new Date(2026, 7, 1), validUntil: new Date(2026, 7, 21), applicableWeekdays: [0, 6] }),
    ).toBe("Weekends · 1 Aug – 21 Aug 2026");
  });

  it("returns null without a weekday rule", () => {
    expect(formatWeekdayValidity({ validFrom: new Date(), validUntil: new Date() })).toBeNull();
  });
});

describe("getExpiryInfo", () => {
  it("returns null for an inferred validUntil (AC21)", () => {
    const soon = new Date(Date.now() + 2 * 86_400_000);
    expect(getExpiryInfo(soon)).toEqual({ label: "Expires soon", isExpired: false });
    expect(getExpiryInfo(soon, true)).toBeNull();
  });
});
