/**
 * resolveApplicableDates — unit tests
 * Spec: specs/features/044-ai-offer-enrichment.md (AC1, AC2, Edge Cases)
 *       specs/features/084-applicable-dates-strict-date-policy.md (AC1, AC4)
 */
import { describe, it, expect, afterEach } from "vitest";
import { resolveApplicableDates } from "./resolveApplicableDates";

const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));
const NOW = d(2026, 1, 1);

describe("resolveApplicableDates", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  it("resolves 'every Thursday from 1st to 21st of August' to the matching Thursdays (044 AC1)", () => {
    const result = resolveApplicableDates(
      "Offer applicable every Thursday from 1st to 21st of August 2026 only.",
      d(2026, 1, 1),
      d(2026, 12, 31),
      { now: NOW },
    );
    expect(result).toEqual(["2026-08-06", "2026-08-13", "2026-08-20"]);
  });

  it("clamps a date range that starts before validFrom to the outer window", () => {
    const result = resolveApplicableDates(
      "Every Thursday from 1st to 21st of August 2026 only.",
      d(2026, 8, 10),
      d(2026, 12, 31),
      { now: NOW },
    );
    expect(result).toEqual(["2026-08-13", "2026-08-20"]);
  });

  it("returns undefined when conditions text has no weekday pattern (044 AC2)", () => {
    expect(
      resolveApplicableDates("Standard terms and conditions apply.", d(2026, 1, 1), d(2026, 12, 31)),
    ).toBeUndefined();
  });

  it("returns undefined when conditions text is empty/undefined", () => {
    expect(resolveApplicableDates(undefined, new Date(), new Date())).toBeUndefined();
    expect(resolveApplicableDates("   ", new Date(), new Date())).toBeUndefined();
  });

  it("resolves 'weekends only' against the full outer window", () => {
    const result = resolveApplicableDates("Valid on weekends only.", d(2026, 8, 1), d(2026, 8, 9), { now: NOW });
    expect(result).toEqual(["2026-08-01", "2026-08-02", "2026-08-08", "2026-08-09"]);
  });

  it("handles 'Sat & Sun only' phrasing the same as 'weekends'", () => {
    expect(resolveApplicableDates("Applicable Sat & Sun only.", d(2026, 8, 1), d(2026, 8, 2), { now: NOW })).toEqual([
      "2026-08-01",
      "2026-08-02",
    ]);
  });

  it("fails open on self-contradictory conditions text", () => {
    expect(
      resolveApplicableDates(
        "Valid every day except Thursdays, applicable only on Thursdays.",
        d(2026, 8, 1),
        d(2026, 8, 31),
      ),
    ).toBeUndefined();
  });

  it("returns undefined when the outer validity window is missing or inverted", () => {
    expect(resolveApplicableDates("Every Thursday.", undefined, undefined)).toBeUndefined();
    expect(resolveApplicableDates("Every Thursday.", d(2026, 8, 21), d(2026, 8, 1))).toBeUndefined();
  });

  it("returns undefined when the resolved range yields no matching weekday", () => {
    expect(
      resolveApplicableDates("Every Thursday from 1st to 2nd of August 2026.", d(2026, 1, 1), d(2026, 12, 31), {
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it("expands a range rule: [1,2,3,4] over a Mon–Sun week → 4 dates (084 AC4)", () => {
    // 3 Aug 2026 is a Monday
    expect(resolveApplicableDates("Valid Mon–Thu", d(2026, 8, 3), d(2026, 8, 9), { now: NOW })).toEqual([
      "2026-08-03",
      "2026-08-04",
      "2026-08-05",
      "2026-08-06",
    ]);
    expect(
      resolveApplicableDates(undefined, d(2026, 8, 3), d(2026, 8, 9), { weekdays: [1, 2, 3, 4], now: NOW }),
    ).toHaveLength(4);
  });

  it("'Fridays from 1st–21st Aug' inside an Aug–Dec range → Fridays 1–21 Aug only", () => {
    expect(
      resolveApplicableDates("Fridays from 1st–21st Aug", d(2026, 8, 1), d(2026, 12, 31), { now: NOW }),
    ).toEqual(["2026-08-07", "2026-08-14", "2026-08-21"]);
  });

  it("same ISO output under TZ=UTC and TZ=Asia/Colombo", () => {
    process.env.TZ = "Asia/Colombo";
    const colombo = resolveApplicableDates("every Tuesday", d(2026, 10, 1), d(2026, 10, 31), { now: NOW });
    process.env.TZ = "UTC";
    const utc = resolveApplicableDates("every Tuesday", d(2026, 10, 1), d(2026, 10, 31), { now: NOW });
    expect(colombo).toEqual(utc);
    expect(utc).toEqual(["2026-10-06", "2026-10-13", "2026-10-20", "2026-10-27"]);
  });

  it("caps the expansion at now + 365 days", () => {
    const result = resolveApplicableDates("every Tuesday", d(2026, 1, 1), d(2030, 12, 31), { now: NOW })!;
    expect(result.at(-1)! <= "2027-01-01").toBe(true);
    expect(result.length).toBeGreaterThanOrEqual(52);
    expect(result.length).toBeLessThanOrEqual(53);
  });
});
