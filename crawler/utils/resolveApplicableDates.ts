/**
 * Resolves weekday redemption rules (e.g. "every Thursday from 1st to 21st of
 * August") into a concrete list of ISO calendar dates within the offer's
 * outer [validFrom, validUntil] window.
 *
 * Deterministic on purpose: the weekday/date arithmetic needs to be exact and
 * independently testable, so it is not delegated to a model. Used by both the
 * crawler's date normalisation (spec 084, `normalizeOfferDates`) and the AI
 * enrichment workflow (spec 044, `enrichOffer.ts`, which feeds image-OCR text
 * through this same function).
 *
 * All arithmetic is in UTC calendar days (dates are stored as UTC midnight),
 * so results do not depend on the process timezone.
 *
 * Spec: specs/features/044-ai-offer-enrichment.md (AC1, AC2)
 *       specs/features/084-applicable-dates-strict-date-policy.md (AC1, AC4)
 */
import { parseDateRange } from "./parseDateRange";
import { parseWeekdayRule } from "./parseWeekdayRule";

const DAY_MS = 86_400_000;
/** Default expansion horizon: never expand more than this far past `now`. */
export const EXPANSION_HORIZON_DAYS = 365;

export interface ResolveApplicableDatesOptions {
  /** Weekdays from `parseWeekdayRule`; parsed from the text when omitted. */
  weekdays?: number[];
  /** Reference date for the expansion cap (default: current time). */
  now?: Date;
  /** Cap in days past `now` (default 365). */
  horizonDays?: number;
}

function startOfUtcDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** "YYYY-MM-DD" of a date's UTC calendar day. */
export function toIsoDay(d: Date): string {
  return new Date(startOfUtcDay(d)).toISOString().slice(0, 10);
}

/**
 * Returns the sorted, deduped ISO ("YYYY-MM-DD") dates on which the offer is
 * redeemable, or `undefined` when there is no weekday rule, the text is
 * self-contradictory, the outer window is missing/invalid, or no day matches —
 * fails open rather than guessing.
 */
export function resolveApplicableDates(
  conditionsText: string | undefined,
  validFrom: Date | undefined,
  validUntil: Date | undefined,
  opts: ResolveApplicableDatesOptions = {},
): string[] | undefined {
  if (!validFrom || !validUntil) return undefined;
  if (isNaN(validFrom.getTime()) || isNaN(validUntil.getTime())) return undefined;
  if (validUntil < validFrom) return undefined;

  const weekdays = opts.weekdays ?? parseWeekdayRule(conditionsText);
  if (!weekdays || weekdays.length === 0) return undefined;

  let start = startOfUtcDay(validFrom);
  let end = startOfUtcDay(validUntil);

  // Narrow by an explicit in-text sub-range ("Fridays from 1st–21st Aug").
  // Missing years are inferred relative to the offer's own start.
  if (conditionsText) {
    const sub = parseDateRange(conditionsText, { now: new Date(start) });
    if (sub.validFrom && sub.validUntil) {
      start = Math.max(start, sub.validFrom.getTime());
      end = Math.min(end, sub.validUntil.getTime());
    }
  }

  const now = opts.now ?? new Date();
  const horizon = startOfUtcDay(now) + (opts.horizonDays ?? EXPANSION_HORIZON_DAYS) * DAY_MS;
  end = Math.min(end, horizon);
  if (start > end) return undefined;

  const wanted = new Set(weekdays);
  const dates: string[] = [];
  for (let t = start; t <= end; t += DAY_MS) {
    const d = new Date(t);
    if (wanted.has(d.getUTCDay())) dates.push(d.toISOString().slice(0, 10));
  }
  return dates.length > 0 ? dates : undefined;
}
