/**
 * normalizeOfferDates — deterministic date post-processing between a
 * scraper's `scrape()` and `upsertOffers()` (no I/O, no LLM).
 *
 * For each scraped offer:
 *  1. keep the scraper's validFrom/validUntil (drop validFrom if it is after validUntil);
 *  2. fill a still-missing date from the text (`parseDateRange` over description, then title);
 *  3. fill anything still missing with the fallback rule — validFrom = first-seen (today),
 *     validUntil = scrapedAt + 7 days — and flag it `…Inferred: true`;
 *  4. detect a weekday rule (`parseWeekdayRule` over title + description; merchant is never scanned);
 *  5. expand it into `applicableDates` (capped at now + 365 days), dropping an empty rule;
 *     with no weekday rule, a split day range ("3 to 6 and 28 to 31 December") gives
 *     its exact days as `applicableDates` instead (spec 101);
 *  6. validate with `OfferInputSchema` — failures are counted, never thrown.
 *
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC5–AC7, AC10–AC12)
 */
import {
  OfferInputSchema,
  type OfferInput,
  type ScrapedOffer,
} from "../../specs/data/offer.schema";
import { parseDateRange, parseDaySegments, type DateRangeResult } from "./parseDateRange";
import { parseWeekdayRule } from "./parseWeekdayRule";
import { resolveApplicableDates, toIsoDay } from "./resolveApplicableDates";

const DAY_MS = 86_400_000;
/** Rolling fallback window for a missing validUntil (spec 084 Decisions: Option A, N = 7). */
export const INFERRED_VALID_UNTIL_DAYS = 7;

export interface NormalizeStats {
  datesInferred: { validFrom: number; validUntil: number };
  datesFromText: number;
  skippedInvalid: number;
  weekdayRules: number;
  /** Offers whose applicableDates came from a split day range (spec 101). */
  daySegments: number;
}

export interface NormalizeResult {
  accepted: OfferInput[];
  rejected: ScrapedOffer[];
  stats: NormalizeStats;
}

export interface NormalizeOptions {
  /** The crawl's reference time (first-seen date and expansion cap). */
  now: Date;
  /** Warning sink — defaults to console.warn. */
  warn?: (message: string) => void;
}

function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function validDate(d: Date | undefined): Date | undefined {
  return d instanceof Date && !isNaN(d.getTime()) ? d : undefined;
}

export function emptyNormalizeStats(): NormalizeStats {
  return { datesInferred: { validFrom: 0, validUntil: 0 }, datesFromText: 0, skippedInvalid: 0, weekdayRules: 0, daySegments: 0 };
}

export function normalizeOfferDates(offers: ScrapedOffer[], opts: NormalizeOptions): NormalizeResult {
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const today = utcMidnight(opts.now);
  const stats = emptyNormalizeStats();
  const accepted: OfferInput[] = [];
  const rejected: ScrapedOffer[] = [];

  for (const offer of offers) {
    const label = `[normalize] ${offer.bank} "${offer.title}"`;

    // 1. Listing/API dates.
    let validFrom = validDate(offer.validFrom);
    let validUntil = validDate(offer.validUntil);
    if (validFrom && validUntil && validUntil < validFrom) {
      warn(`${label}: validUntil is before validFrom — dropping validFrom`);
      validFrom = undefined;
    }

    // 2. Text dates — only fill missing fields, never overwrite a scraper date.
    let fromText = false;
    for (const text of [offer.description, offer.title]) {
      if (validFrom && validUntil) break;
      const found: DateRangeResult = parseDateRange(text, { now: opts.now });
      if (!validFrom && found.validFrom && !(validUntil && found.validFrom > validUntil)) {
        validFrom = found.validFrom;
        fromText = true;
      }
      if (!validUntil && found.validUntil && !(validFrom && found.validUntil < validFrom)) {
        validUntil = found.validUntil;
        fromText = true;
      }
    }

    // 3. Fallback rule.
    let validFromInferred = false;
    let validUntilInferred = false;
    if (!validFrom) {
      validFrom = validUntil && validUntil < today ? validUntil : today;
      validFromInferred = true;
    }
    if (!validUntil) {
      const scrapedAt = validDate(offer.scrapedAt) ?? opts.now;
      const base = utcMidnight(scrapedAt) > validFrom ? utcMidnight(scrapedAt) : validFrom;
      validUntil = new Date(base.getTime() + INFERRED_VALID_UNTIL_DAYS * DAY_MS);
      validUntilInferred = true;
    }

    // 4–5. Weekday rule and expansion.
    const ruleText = [offer.title, offer.description].filter(Boolean).join(" ");
    let applicableWeekdays = parseWeekdayRule(ruleText);
    let applicableDates: string[] | undefined;
    if (applicableWeekdays) {
      applicableDates = resolveApplicableDates(ruleText, validFrom, validUntil, {
        weekdays: applicableWeekdays,
        now: opts.now,
      });
      if (!applicableDates) {
        warn(`${label}: weekday rule [${applicableWeekdays.join(",")}] matches no day in range — dropping it`);
        applicableWeekdays = undefined;
      }
    }

    // 5b. Split day ranges ("3 to 6 and 28 to 31 December") → exact days (spec 101 AC9).
    //     A weekday rule wins; days outside [validFrom, validUntil] are dropped.
    let segmentDates: string[] | undefined;
    if (!applicableWeekdays) {
      const from = toIsoDay(validFrom);
      const until = toIsoDay(validUntil);
      for (const text of [offer.description, offer.title]) {
        const days = parseDaySegments(text, { now: opts.now });
        if (!days) continue;
        const inRange = days.filter((d) => d >= from && d <= until);
        if (inRange.length > 0) segmentDates = inRange;
        break;
      }
    }

    const candidate: Record<string, unknown> = {
      ...offer,
      validFrom,
      validUntil,
      validFromInferred,
      validUntilInferred,
    };
    if (applicableWeekdays && applicableDates) {
      candidate.applicableWeekdays = applicableWeekdays;
      candidate.applicableDates = applicableDates;
    } else if (segmentDates) {
      delete candidate.applicableWeekdays;
      candidate.applicableDates = segmentDates;
    } else {
      delete candidate.applicableWeekdays;
      delete candidate.applicableDates;
    }

    // 6. Validate.
    const parsed = OfferInputSchema.safeParse(candidate);
    if (parsed.success) {
      // Stats count stored offers only; a rejected offer is counted in skippedInvalid.
      accepted.push(parsed.data);
      if (fromText) stats.datesFromText++;
      if (validFromInferred) stats.datesInferred.validFrom++;
      if (validUntilInferred) stats.datesInferred.validUntil++;
      if (candidate.applicableWeekdays) stats.weekdayRules++;
      else if (candidate.applicableDates) stats.daySegments++;
    } else {
      stats.skippedInvalid++;
      rejected.push(offer);
      warn(`${label}: failed OfferInputSchema after normalisation — ${parsed.error.issues.map((i) => i.path.join(".") + ": " + i.message).join("; ")}`);
    }
  }

  return { accepted, rejected, stats };
}
