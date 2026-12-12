/**
 * parseDateRange — find an offer's validity dates in free text.
 *
 * Handles explicit ranges, compact ranges ("1st – 31st October 2026",
 * "01/10/2026 - 31/10/2026"), US order ("October 1 – 31, 2026",
 * "Till August 31, 2026"), end-only ("till …"), start-only ("from … onwards"),
 * single days and month-only phrases ("throughout August"), with missing-year
 * inference relative to `now`.
 *
 * All dates are UTC midnight of the calendar day (`Date.UTC`), so results do
 * not depend on the process timezone.
 *
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC2)
 */

export interface DateRangeResult {
  validFrom?: Date;
  validUntil?: Date;
}

export interface ParseDateRangeOptions {
  now: Date;
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const MON =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?(?![\\d])";
const YEAR = "\\d{4}(?!\\d)";

// One date mention, non-capturing: "1st October 2026", "Oct 1, 2026", "01/10/2026".
const DATE =
  `(?:\\b${DAY}\\s*(?:of\\s+)?${MON}\\b(?:,?\\s*${YEAR})?` +
  `|\\b${MON}\\s+${DAY}(?:,?\\s*${YEAR})?` +
  `|\\b\\d{1,2}[/.]\\d{1,2}[/.]${YEAR})`;

const RANGE_SEP = "(?:-|to|till|until|through|thru)";

const re = (src: string) => new RegExp(src, "i");

const P_RANGE = re(`(${DATE})\\s*${RANGE_SEP}\\s*(${DATE})`);
const P_COMPACT = re(
  `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*${RANGE_SEP}\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(${MON})\\b(?:,?\\s*(${YEAR}))?`,
);
const P_US_COMPACT = re(
  `\\b(${MON})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*${RANGE_SEP}\\s*(\\d{1,2})(?:st|nd|rd|th)?(?![\\d])(?:,?\\s*(${YEAR}))?`,
);
const P_END = re(
  `\\b(?:till|until|untill|up\\s*to|upto|through|thru|ends?\\s+on|expires?\\s+on|expiry\\s*(?:date)?|expiration\\s*(?:date)?|on\\s+or\\s+before|before)\\s*:?\\s*(?:the\\s+)?(${DATE})`,
);
const P_START = re(
  `\\b(?:from|starting(?:\\s+(?:from|on))?|starts?\\s+on|commencing(?:\\s+(?:from|on))?|effective(?:\\s+from)?)\\s*:?\\s*(?:the\\s+)?(${DATE})`,
);
const P_SINGLE_ON = re(`\\bon\\s+(?:the\\s+)?(${DATE})`);
const P_SINGLE_ONLY = re(`(${DATE})\\s+only\\b`);
const P_MONTH = re(
  `\\b(?:throughout(?:\\s+the\\s+month\\s+of)?|during(?:\\s+the\\s+month\\s+of)?|(?:valid|applicable|available)\\s+(?:in|for|during|throughout)(?:\\s+the\\s+month\\s+of)?|(?:for|in)\\s+the\\s+month\\s+of)\\s+(${MON})\\b(?!\\s*\\d{1,2}(?:st|nd|rd|th)?(?!\\d))(?:,?\\s*(${YEAR}))?`,
);

interface DateParts {
  day: number;
  month: number;
  year?: number;
}

function monthIndex(word: string): number | undefined {
  return MONTHS[word.toLowerCase().replace(/\.$/, "")];
}

/** Parse one DATE mention into its parts. */
function parseMention(s: string): DateParts | undefined {
  const t = s.trim();
  let m = t.match(re(`^(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(${MON})(?:,?\\s*(\\d{4}))?$`));
  if (m) {
    const month = monthIndex(m[2]!);
    if (month === undefined) return undefined;
    return { day: +m[1]!, month, year: m[3] ? +m[3] : undefined };
  }
  m = t.match(re(`^(${MON})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?$`));
  if (m) {
    const month = monthIndex(m[1]!);
    if (month === undefined) return undefined;
    return { day: +m[2]!, month, year: m[3] ? +m[3] : undefined };
  }
  m = t.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  if (m) return { day: +m[1]!, month: +m[2]! - 1, year: +m[3]! };
  return undefined;
}

/** Build a UTC-midnight date; `undefined` for impossible days ("31st" of a 30-day month). */
export function utcDate(year: number, month: number, day: number): Date | undefined {
  if (month < 0 || month > 11 || day < 1 || day > 31) return undefined;
  const d = new Date(Date.UTC(year, month, day));
  if (d.getUTCMonth() !== month || d.getUTCDate() !== day) return undefined;
  return d;
}

const DAY_MS = 86_400_000;
const ROLLOVER_MS = 30 * DAY_MS;

/**
 * Resolve years for a (from?, until?) pair.
 * - until without year: now's year, +1 when that is > 30 days before now.
 * - from without year: until's year (−1 if that puts from after until), else
 *   now's year when there is no until.
 */
function resolve(from: DateParts | undefined, until: DateParts | undefined, now: Date): DateRangeResult {
  const nowYear = now.getUTCFullYear();
  let untilDate: Date | undefined;
  if (until) {
    if (until.year !== undefined) {
      untilDate = utcDate(until.year, until.month, until.day);
    } else {
      untilDate = utcDate(nowYear, until.month, until.day);
      if (untilDate && untilDate.getTime() < now.getTime() - ROLLOVER_MS) {
        untilDate = utcDate(nowYear + 1, until.month, until.day);
      }
    }
  }

  let fromDate: Date | undefined;
  if (from) {
    if (from.year !== undefined) {
      fromDate = utcDate(from.year, from.month, from.day);
    } else if (untilDate) {
      const y = untilDate.getUTCFullYear();
      fromDate = utcDate(y, from.month, from.day);
      if (fromDate && fromDate > untilDate) fromDate = utcDate(y - 1, from.month, from.day);
    } else {
      fromDate = utcDate(nowYear, from.month, from.day);
    }
  }

  const result: DateRangeResult = {};
  if (fromDate) result.validFrom = fromDate;
  if (untilDate) result.validUntil = untilDate;
  return result;
}

export function parseDateRange(text: string | undefined, { now }: ParseDateRangeOptions): DateRangeResult {
  if (!text || !text.trim()) return {};
  const t = text.replace(/[–—]/g, "-").replace(/\s+/g, " ");

  // 1. Explicit range: two full mentions.
  let m = t.match(P_RANGE);
  if (m) {
    const from = parseMention(m[1]!);
    const until = parseMention(m[2]!);
    if (from && until) {
      // "1 Oct to 31 Oct 2026": a missing start year follows the end date.
      return resolve(from, until, now);
    }
  }

  // 2. Compact: "1st – 31st October 2026".
  m = t.match(P_COMPACT);
  if (m) {
    const month = monthIndex(m[3]!);
    if (month !== undefined) {
      const year = m[4] ? +m[4] : undefined;
      return resolve({ day: +m[1]!, month, year }, { day: +m[2]!, month, year }, now);
    }
  }

  // 3. US compact: "October 1 – 31, 2026".
  m = t.match(P_US_COMPACT);
  if (m) {
    const month = monthIndex(m[1]!);
    if (month !== undefined) {
      const year = m[4] ? +m[4] : undefined;
      return resolve({ day: +m[2]!, month, year }, { day: +m[3]!, month, year }, now);
    }
  }

  // 4/5. End-only and start-only cues (may both appear, non-contiguous).
  const endM = t.match(P_END);
  const startM = t.match(P_START);
  const until = endM ? parseMention(endM[1]!) : undefined;
  const from = startM ? parseMention(startM[1]!) : undefined;
  if (from || until) return resolve(from, until, now);

  // 6. Single day: "on 25th October 2026", "25th October only".
  m = t.match(P_SINGLE_ON) ?? t.match(P_SINGLE_ONLY);
  if (m) {
    const day = parseMention(m[1]!);
    if (day) {
      const r = resolve(undefined, day, now);
      return r.validUntil ? { validFrom: r.validUntil, validUntil: r.validUntil } : {};
    }
  }

  // 7. Month only: "throughout August", "during the month of February 2028".
  m = t.match(P_MONTH);
  if (m) {
    const month = monthIndex(m[1]!);
    if (month !== undefined) {
      const year = m[2] ? +m[2] : undefined;
      let y = year ?? now.getUTCFullYear();
      let last = new Date(Date.UTC(y, month + 1, 0));
      if (year === undefined && last.getTime() < now.getTime() - ROLLOVER_MS) {
        y += 1;
        last = new Date(Date.UTC(y, month + 1, 0));
      }
      return { validFrom: new Date(Date.UTC(y, month, 1)), validUntil: last };
    }
  }

  return {};
}
