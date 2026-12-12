/**
 * parseWeekdayRule — unit tests
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC3)
 */
import { describe, it, expect } from "vitest";
import { parseWeekdayRule } from "./parseWeekdayRule";

describe("parseWeekdayRule", () => {
  it.each(["every Tuesday", "on Tuesdays", "Tuesdays only", "only on Tuesday"])("%s → [2]", (text) => {
    expect(parseWeekdayRule(text)).toEqual([2]);
  });

  it("lists: 'Fridays & Saturdays' → [5,6]; 'Fri, Sat and Sun' → [0,5,6]; 'Monday/Wednesday' → [1,3]", () => {
    expect(parseWeekdayRule("Valid on Fridays & Saturdays")).toEqual([5, 6]);
    expect(parseWeekdayRule("Fri, Sat and Sun")).toEqual([0, 5, 6]);
    expect(parseWeekdayRule("Monday/Wednesday")).toEqual([1, 3]);
  });

  it.each(["Mon–Thu", "Mon - Thu", "Monday to Thursday", "Mon—Thu"])("range %s → [1,2,3,4]", (text) => {
    expect(parseWeekdayRule(`Valid ${text}`)).toEqual([1, 2, 3, 4]);
  });

  it("'from Monday through Friday' → [1..5]", () => {
    expect(parseWeekdayRule("Valid from Monday through Friday")).toEqual([1, 2, 3, 4, 5]);
  });

  it("wrapping range 'Fri–Sun' → [0,5,6]", () => {
    expect(parseWeekdayRule("Fri–Sun")).toEqual([0, 5, 6]);
  });

  it("weekends / 'Sat & Sun' → [0,6]; weekdays / 'week days' → [1..5]", () => {
    expect(parseWeekdayRule("Valid on weekends")).toEqual([0, 6]);
    expect(parseWeekdayRule("weekend only")).toEqual([0, 6]);
    expect(parseWeekdayRule("Applicable Sat & Sun only.")).toEqual([0, 6]);
    expect(parseWeekdayRule("weekdays")).toEqual([1, 2, 3, 4, 5]);
    expect(parseWeekdayRule("on week days")).toEqual([1, 2, 3, 4, 5]);
  });

  it("exclusions: 'every day except Sundays' → [1..6]; 'weekdays excluding Fridays' → [1..4]", () => {
    expect(parseWeekdayRule("every day except Sundays")).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseWeekdayRule("weekdays excluding Fridays")).toEqual([1, 2, 3, 4]);
    expect(parseWeekdayRule("Not valid on Fridays")).toEqual([0, 1, 2, 3, 4, 6]);
    expect(parseWeekdayRule("Valid all days excluding weekends")).toEqual([1, 2, 3, 4, 5]);
  });

  it.each(["everyday", "7 days a week", "Valid daily", "all days"])("every-day phrasing %s → undefined", (text) => {
    expect(parseWeekdayRule(text)).toBeUndefined();
  });

  it.each(["Sun Siyam resort", "Mon Repos café", "Sat-Nav", "Wed in the city"])(
    "abbreviation guard: %s → undefined",
    (text) => {
      expect(parseWeekdayRule(text)).toBeUndefined();
    },
  );

  it("abbreviation after a cue counts: 'every Fri' → [5]", () => {
    expect(parseWeekdayRule("every Fri")).toEqual([5]);
  });

  it("contradiction → undefined", () => {
    expect(parseWeekdayRule("every day except Thursdays, valid only on Thursdays")).toBeUndefined();
  });

  it("People's Bank 'Validity: Till August 31, 2026 ((Every Monday & Wednesday))' → [1,3]", () => {
    expect(parseWeekdayRule("Validity: Till August 31, 2026 ((Every Monday & Wednesday))")).toEqual([1, 3]);
  });

  it("a day name followed by a date is a calendar day, not a rule", () => {
    expect(parseWeekdayRule("Offer starts Monday, 1st October 2026")).toBeUndefined();
  });

  it("all seven days, empty and undefined text → undefined", () => {
    expect(parseWeekdayRule("Monday to Sunday")).toBeUndefined();
    expect(parseWeekdayRule("")).toBeUndefined();
    expect(parseWeekdayRule(undefined)).toBeUndefined();
    expect(parseWeekdayRule("20% off at all outlets")).toBeUndefined();
  });

  it("does not match day abbreviations inside words (month, wedding, satisfaction)", () => {
    expect(parseWeekdayRule("Valid for one month on wedding packages, satisfaction guaranteed")).toBeUndefined();
  });
});
