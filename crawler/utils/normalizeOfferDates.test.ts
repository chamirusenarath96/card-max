/**
 * normalizeOfferDates — unit tests
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC6, AC7, AC10, AC11, AC12)
 */
import { describe, it, expect, vi } from "vitest";
import { normalizeOfferDates } from "./normalizeOfferDates";
import type { ScrapedOffer } from "../../specs/data/offer.schema";

const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));
const NOW = new Date(Date.UTC(2026, 9, 15, 3, 0)); // 15 Oct 2026 03:00Z

function offer(overrides: Partial<ScrapedOffer> = {}): ScrapedOffer {
  return {
    bank: "hnb",
    bankDisplayName: "HNB",
    title: "20% off at Test Merchant",
    merchant: "Test Merchant",
    category: "dining",
    offerType: "percentage",
    discountPercentage: 20,
    sourceUrl: "https://example.com/offer",
    scrapedAt: NOW,
    ...overrides,
  };
}

describe("normalizeOfferDates", () => {
  it("keeps scraper dates and fills only the missing one from text (AC6, AC10)", () => {
    const { accepted, stats } = normalizeOfferDates(
      [
        offer({
          validUntil: d(2026, 11, 30),
          description: "Valid from 1st October 2026 to 31st December 2026",
        }),
      ],
      { now: NOW, warn: vi.fn() },
    );
    expect(accepted).toHaveLength(1);
    // validUntil from the scraper is kept even though the text says 31 Dec.
    expect(accepted[0]!.validUntil).toEqual(d(2026, 11, 30));
    expect(accepted[0]!.validFrom).toEqual(d(2026, 10, 1));
    expect(accepted[0]!.validFromInferred).toBe(false);
    expect(accepted[0]!.validUntilInferred).toBe(false);
    expect(stats.datesFromText).toBe(1);
    expect(stats.datesInferred).toEqual({ validFrom: 0, validUntil: 0 });
  });

  it("falls back to the title when the description has no date", () => {
    const { accepted } = normalizeOfferDates(
      [offer({ title: "15% off till 31st December 2026", validFrom: d(2026, 10, 1), description: "No dates here" })],
      { now: NOW, warn: vi.fn() },
    );
    expect(accepted[0]!.validUntil).toEqual(d(2026, 12, 31));
  });

  it("drops validFrom and warns when validUntil < validFrom (AC6)", () => {
    const warn = vi.fn();
    const { accepted } = normalizeOfferDates([offer({ validFrom: d(2026, 11, 1), validUntil: d(2026, 10, 20) })], {
      now: NOW,
      warn,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("dropping validFrom"));
    expect(accepted[0]!.validUntil).toEqual(d(2026, 10, 20));
    // validFrom re-filled by the fallback rule (first-seen = today).
    expect(accepted[0]!.validFrom).toEqual(d(2026, 10, 15));
    expect(accepted[0]!.validFromInferred).toBe(true);
  });

  it("'every Tuesday' with range 1–31 Oct 2026 → weekdays [2] + the four Tuesdays (AC7)", () => {
    const { accepted, stats } = normalizeOfferDates(
      [offer({ description: "Valid every Tuesday", validFrom: d(2026, 10, 1), validUntil: d(2026, 10, 31) })],
      { now: NOW, warn: vi.fn() },
    );
    expect(accepted[0]!.applicableWeekdays).toEqual([2]);
    expect(accepted[0]!.applicableDates).toEqual(["2026-10-06", "2026-10-13", "2026-10-20", "2026-10-27"]);
    expect(stats.weekdayRules).toBe(1);
  });

  it("drops a weekday rule whose expansion is empty, with a warning (AC7)", () => {
    const warn = vi.fn();
    const { accepted, stats } = normalizeOfferDates(
      // 5–9 Oct 2026 is Mon–Fri: no Sunday.
      [offer({ description: "Every Sunday", validFrom: d(2026, 10, 5), validUntil: d(2026, 10, 9) })],
      { now: NOW, warn },
    );
    expect(accepted[0]!.applicableWeekdays).toBeUndefined();
    expect(accepted[0]!.applicableDates).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("matches no day"));
    expect(stats.weekdayRules).toBe(0);
  });

  it("never scans the merchant for weekday words", () => {
    const { accepted } = normalizeOfferDates(
      [offer({ merchant: "Friday's Bistro", validFrom: d(2026, 10, 1), validUntil: d(2026, 10, 31) })],
      { now: NOW, warn: vi.fn() },
    );
    expect(accepted[0]!.applicableWeekdays).toBeUndefined();
  });

  it("no date anywhere → validFrom = first-seen, validUntil = scrapedAt + 7 days, both flagged (AC10, AC11)", () => {
    const { accepted, rejected, stats } = normalizeOfferDates([offer({ description: "Great deal" })], {
      now: NOW,
      warn: vi.fn(),
    });
    expect(rejected).toHaveLength(0);
    expect(accepted[0]!.validFrom).toEqual(d(2026, 10, 15));
    expect(accepted[0]!.validUntil).toEqual(d(2026, 10, 22));
    expect(accepted[0]!.validFromInferred).toBe(true);
    expect(accepted[0]!.validUntilInferred).toBe(true);
    expect(stats.datesInferred).toEqual({ validFrom: 1, validUntil: 1 });
  });

  it("an inferred validFrom never lands after a real validUntil that has already passed", () => {
    const { accepted } = normalizeOfferDates([offer({ validUntil: d(2026, 10, 1) })], { now: NOW, warn: vi.fn() });
    expect(accepted[0]!.validFrom).toEqual(d(2026, 10, 1));
  });

  it("counts datesFromText / datesInferred / skippedInvalid / weekdayRules across a batch (AC12)", () => {
    const warn = vi.fn();
    const { accepted, rejected, stats } = normalizeOfferDates(
      [
        offer({ title: "A", description: "Valid till 30th November 2026" }), // text until, inferred from
        offer({ title: "B", description: "Weekends only" }), // both inferred + weekday rule
        offer({ title: "C", validFrom: d(2026, 10, 1), validUntil: d(2026, 10, 31) }), // nothing to do
        offer({ title: "D", sourceUrl: "not-a-url" }), // fails OfferInputSchema
      ],
      { now: NOW, warn },
    );
    expect(accepted.map((o) => o.title)).toEqual(["A", "B", "C"]);
    expect(rejected.map((o) => o.title)).toEqual(["D"]);
    expect(stats).toEqual({
      datesFromText: 1,
      datesInferred: { validFrom: 2, validUntil: 1 }, // the rejected offer D is not counted
      skippedInvalid: 1,
      weekdayRules: 1,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed OfferInputSchema"));
  });

  it("every accepted offer has both dates (AC10)", () => {
    const { accepted } = normalizeOfferDates(
      [offer(), offer({ title: "x", validUntil: d(2027, 1, 1) }), offer({ title: "y", validFrom: d(2026, 9, 1) })],
      { now: NOW, warn: vi.fn() },
    );
    for (const o of accepted) {
      expect(o.validFrom).toBeInstanceOf(Date);
      expect(o.validUntil).toBeInstanceOf(Date);
      expect(o.validUntil.getTime()).toBeGreaterThanOrEqual(o.validFrom.getTime());
    }
  });
});
