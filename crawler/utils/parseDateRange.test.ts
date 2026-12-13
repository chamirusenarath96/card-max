/**
 * parseDateRange — unit tests
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC2, AC4)
 */
import { describe, it, expect, afterEach } from "vitest";
import { parseDateRange } from "./parseDateRange";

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
