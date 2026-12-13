/**
 * dateFilters — unit tests
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC16, AC17, AC18)
 */
import { describe, it, expect } from "vitest";
import {
  dayKey,
  applicableOn,
  applicableWithin,
  buildActiveDateConditions,
  buildOverlapConditions,
} from "./dateFilters";

const NO_DATES = [{ applicableDates: { $exists: false } }, { applicableDates: { $size: 0 } }];

describe("dateFilters", () => {
  it("dayKey uses the UTC calendar day", () => {
    expect(dayKey(new Date("2026-10-06T00:00:00Z"))).toBe("2026-10-06");
    expect(dayKey(new Date("2026-10-06T23:59:59Z"))).toBe("2026-10-06");
  });

  it("activeOn builds the range clauses plus the applicableDates $or with the UTC day key (AC16)", () => {
    const d = new Date("2026-10-06");
    const conds = buildActiveDateConditions({ activeOn: d });
    expect(conds).toEqual([
      { $or: [{ validFrom: { $lte: d } }, { validFrom: null }] },
      { $or: [{ validUntil: { $gte: d } }, { validUntil: { $exists: false } }] },
      { $or: [...NO_DATES, { applicableDates: "2026-10-06" }] },
    ]);
    expect(applicableOn(d)).toEqual(conds[2]);
  });

  it("activeFrom/activeTo build $elemMatch with only the given bounds (AC17)", () => {
    const from = new Date("2026-03-01");
    const to = new Date("2026-06-30");
    expect(applicableWithin(from, to)).toEqual({
      $or: [...NO_DATES, { applicableDates: { $elemMatch: { $gte: "2026-03-01", $lte: "2026-06-30" } } }],
    });
    expect(buildActiveDateConditions({ activeFrom: from }).at(-1)).toEqual({
      $or: [...NO_DATES, { applicableDates: { $elemMatch: { $gte: "2026-03-01" } } }],
    });
    expect(buildActiveDateConditions({ activeTo: to }).at(-1)).toEqual({
      $or: [...NO_DATES, { applicableDates: { $elemMatch: { $lte: "2026-06-30" } } }],
    });
  });

  it("no date params → no conditions", () => {
    expect(buildActiveDateConditions({})).toEqual([]);
  });

  it("overlap conditions for similar offers use the source window (AC18)", () => {
    const from = new Date("2026-01-01");
    const until = new Date("2026-12-31");
    const conds = buildOverlapConditions(from, until);
    expect(conds).toHaveLength(3);
    expect(conds[2]).toEqual(applicableWithin(from, until));
    expect(buildOverlapConditions(null, null)).toEqual([]);
    expect(buildOverlapConditions(undefined, until)).toHaveLength(2);
  });
});
