/**
 * parseDateRange — unit tests
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC2, AC4)
 */
import { describe, it, expect, afterEach } from "vitest";
import { parseDateRange, parseDaySegments } from "./parseDateRange";

const NOW = new Date(Date.UTC(2026, 9, 15)); // 15 Oct 2026
const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));
const iso = (r: { validFrom?: Date; validUntil?: Date }) => ({
  validFrom: r.validFrom?.toISOString().slice(0, 10),
  validUntil: r.validUntil?.toISOString().slice(0, 10),
});

describe("parseDateRange", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  it("explicit range 'valid from 1st October 2026 to 31st October 2026'", () => {
    expect(parseDateRange("valid from 1st October 2026 to 31st October 2026", { now: NOW })).toEqual({
      validFrom: d(2026, 10, 1),
      validUntil: d(2026, 10, 31),
    });
  });

  it("'from 1 Oct to 31 Oct 2026' — start year inherited from the end", () => {
    expect(iso(parseDateRange("from 1 Oct to 31 Oct 2026", { now: NOW }))).toEqual({
      validFrom: "2026-10-01",
      validUntil: "2026-10-31",
    });
  });

  it("compact '1st – 31st October 2026' and numeric '01/10/2026 - 31/10/2026'", () => {
    const expected = { validFrom: "2026-10-01", validUntil: "2026-10-31" };
    expect(iso(parseDateRange("1st – 31st October 2026", { now: NOW }))).toEqual(expected);
    expect(iso(parseDateRange("Valid 01/10/2026 - 31/10/2026", { now: NOW }))).toEqual(expected);
  });

  it("US order: 'Till August 31, 2026' and 'October 1 – 31, 2026'", () => {
    expect(iso(parseDateRange("Till August 31, 2026", { now: NOW }))).toEqual({
      validFrom: undefined,
      validUntil: "2026-08-31",
    });
    expect(iso(parseDateRange("October 1 – 31, 2026", { now: NOW }))).toEqual({
      validFrom: "2026-10-01",
      validUntil: "2026-10-31",
    });
  });

  it.each([
    "Valid till 30th November 2026",
    "until 30 Nov 2026",
    "up to 30th November 2026",
    "through November 30, 2026",
    "Offer ends on 30th November 2026",
    "Promotion expires on 30/11/2026",
    "Expiration date : 30 Nov 2026",
  ])("end-only: %s → validUntil only", (text) => {
    expect(iso(parseDateRange(text, { now: NOW }))).toEqual({ validFrom: undefined, validUntil: "2026-11-30" });
  });

  it("start-only 'from 5th October onwards' → validFrom only", () => {
    expect(iso(parseDateRange("from 5th October onwards", { now: NOW }))).toEqual({
      validFrom: "2026-10-05",
      validUntil: undefined,
    });
    expect(iso(parseDateRange("starting 5 Oct 2026", { now: NOW })).validFrom).toBe("2026-10-05");
  });

  it("single day 'on 25th October 2026' and '25th October only'", () => {
    const expected = { validFrom: "2026-10-25", validUntil: "2026-10-25" };
    expect(iso(parseDateRange("Valid on 25th October 2026", { now: NOW }))).toEqual(expected);
    expect(iso(parseDateRange("25th October only", { now: NOW }))).toEqual(expected);
  });

  it("month only: 'throughout August' and 'during the month of February 2028' (leap year)", () => {
    const july = new Date(Date.UTC(2026, 6, 10));
    expect(iso(parseDateRange("Valid throughout August", { now: july }))).toEqual({
      validFrom: "2026-08-01",
      validUntil: "2026-08-31",
    });
    expect(iso(parseDateRange("during the month of February 2028", { now: NOW }))).toEqual({
      validFrom: "2028-02-01",
      validUntil: "2028-02-29",
    });
  });

  it("missing-year rollover: 'till 15 Jan' scraped 2026-12-20 → 2027-01-15", () => {
    const r = parseDateRange("Valid till 15 Jan", { now: new Date(Date.UTC(2026, 11, 20)) });
    expect(iso(r)).toEqual({ validFrom: undefined, validUntil: "2027-01-15" });
  });

  it("'15 Dec to 15 Jan 2027' → 2026-12-15 … 2027-01-15", () => {
    expect(iso(parseDateRange("15 Dec to 15 Jan 2027", { now: NOW }))).toEqual({
      validFrom: "2026-12-15",
      validUntil: "2027-01-15",
    });
  });

  it("'since August 2026' and text with no date → {}", () => {
    expect(parseDateRange("Partner since August 2026", { now: NOW })).toEqual({});
    expect(parseDateRange("Up to 20% off on all purchases", { now: NOW })).toEqual({});
    expect(parseDateRange("", { now: NOW })).toEqual({});
    expect(parseDateRange(undefined, { now: NOW })).toEqual({});
  });

  it("an impossible day ('31st November 2026') is treated as missing", () => {
    expect(parseDateRange("Valid till 31st November 2026", { now: NOW })).toEqual({});
  });

  it("output is UTC midnight regardless of process.env.TZ", () => {
    process.env.TZ = "Asia/Colombo";
    const colombo = parseDateRange("valid from 1st October 2026 to 31st October 2026", { now: NOW });
    process.env.TZ = "UTC";
    const utc = parseDateRange("valid from 1st October 2026 to 31st October 2026", { now: NOW });
    expect(colombo).toEqual(utc);
    expect(colombo.validFrom?.toISOString()).toBe("2026-10-01T00:00:00.000Z");
  });
});

// Spec 101 AC8/AC10 — split day ranges / day lists sharing one month.
describe("parseDateRange — split day ranges (spec 101)", () => {
  it("'Valid till 3 to 6 and 28 to 31 December' → 3 Dec – 31 Dec (AC8)", () => {
    expect(iso(parseDateRange("Valid till 3 to 6 and 28 to 31 December", { now: NOW }))).toEqual({
      validFrom: "2026-12-03",
      validUntil: "2026-12-31",
    });
  });

  it("ordinal suffixes: 'Valid till 3rd to 6th and 28th to 31st December' (AC8)", () => {
    expect(iso(parseDateRange("Valid till 3rd to 6th and 28th to 31st December", { now: NOW }))).toEqual({
      validFrom: "2026-12-03",
      validUntil: "2026-12-31",
    });
  });

  it("day list with explicit year: 'on 5th, 12th and 19th December 2027' (AC8)", () => {
    expect(iso(parseDateRange("on 5th, 12th and 19th December 2027", { now: NOW }))).toEqual({
      validFrom: "2027-12-05",
      validUntil: "2027-12-19",
    });
  });

  it("missing year rolls over when the month is long past: '3 & 4 January' → next year (AC8)", () => {
    expect(iso(parseDateRange("3 & 4 January", { now: NOW }))).toEqual({
      validFrom: "2027-01-03",
      validUntil: "2027-01-04",
    });
  });

  it("clamps an impossible end day to the month's last day", () => {
    expect(iso(parseDateRange("5 to 6 and 28 to 31 November 2026", { now: NOW }))).toEqual({
      validFrom: "2026-11-05",
      validUntil: "2026-11-30",
    });
  });

  it("does not read a percentage or an amount as a day", () => {
    expect(parseDaySegments("Up to 45% and 20% off in December", { now: NOW })).toBeUndefined();
    expect(parseDaySegments("Rs. 1,000 and 2,000 off December bills", { now: NOW })).toBeUndefined();
  });
});

describe("parseDaySegments (spec 101)", () => {
  it("expands split ranges into the exact sorted days (AC9)", () => {
    expect(parseDaySegments("Valid from 3 to 6 and 28 to 31 December", { now: NOW })).toEqual([
      "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06",
      "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31",
    ]);
  });

  it("handles en-dashes and day lists", () => {
    expect(parseDaySegments("1–2, 9 & 16 November 2026", { now: NOW })).toEqual([
      "2026-11-01", "2026-11-02", "2026-11-09", "2026-11-16",
    ]);
  });

  it("skips impossible days instead of failing the whole range", () => {
    expect(parseDaySegments("5 to 6 and 28 to 31 November 2026", { now: NOW })).toEqual([
      "2026-11-05", "2026-11-06", "2026-11-28", "2026-11-29", "2026-11-30",
    ]);
  });

  it("a single plain range or a full date range is not a split range (AC10)", () => {
    expect(parseDaySegments("1st – 31st October 2026", { now: NOW })).toBeUndefined();
    expect(parseDaySegments("Valid from 15 November to 31 December 2026", { now: NOW })).toBeUndefined();
    expect(parseDaySegments(undefined, { now: NOW })).toBeUndefined();
  });
});
