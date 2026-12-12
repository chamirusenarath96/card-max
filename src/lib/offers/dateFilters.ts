/**
 * Shared MongoDB date filters for offers (spec 084), used by
 * GET /api/offers (activeOn / activeFrom / activeTo) and
 * GET /api/offers/:id/similar (overlap with the source offer's window).
 *
 * An offer with `applicableDates` (weekday rule, spec 084) only matches when
 * the requested day — or at least one day in the requested window — is one of
 * those dates. Offers without `applicableDates` match on the validity range
 * alone (spec 081 behaviour).
 *
 * The null-tolerant validFrom/validUntil clauses from spec 081 are kept on
 * purpose: after the spec 084 migration every offer has both dates, so they
 * never match, but they keep the site correct if a document ever slips past
 * validation (e.g. a manual Atlas edit).
 */

type Condition = Record<string, unknown>;

/** "YYYY-MM-DD" of the date's UTC calendar day — the format of `applicableDates`. */
export function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export const startsBy = (d: Date): Condition => ({ $or: [{ validFrom: { $lte: d } }, { validFrom: null }] });
export const endsOnOrAfter = (d: Date): Condition => ({
  $or: [{ validUntil: { $gte: d } }, { validUntil: { $exists: false } }],
});

const NO_APPLICABLE_DATES: Condition[] = [
  { applicableDates: { $exists: false } },
  { applicableDates: { $size: 0 } },
];

/** Offer is redeemable on day D (its applicableDates, if any, include D). */
export function applicableOn(d: Date): Condition {
  return { $or: [...NO_APPLICABLE_DATES, { applicableDates: dayKey(d) }] };
}

/** At least one applicableDates entry falls in [from, to] (open-ended on a missing side). */
export function applicableWithin(from?: Date, to?: Date): Condition {
  const range: Record<string, string> = {};
  if (from) range.$gte = dayKey(from);
  if (to) range.$lte = dayKey(to);
  return { $or: [...NO_APPLICABLE_DATES, { applicableDates: { $elemMatch: range } }] };
}

export interface ActiveDateQuery {
  activeOn?: Date;
  activeFrom?: Date;
  activeTo?: Date;
}

/** Conditions to AND into the /api/offers filter; empty when no date param is set. */
export function buildActiveDateConditions({ activeOn, activeFrom, activeTo }: ActiveDateQuery): Condition[] {
  const conditions: Condition[] = [];
  if (activeOn) conditions.push(startsBy(activeOn), endsOnOrAfter(activeOn), applicableOn(activeOn));
  if (activeTo) conditions.push(startsBy(activeTo));
  if (activeFrom) conditions.push(endsOnOrAfter(activeFrom));
  if (activeFrom || activeTo) conditions.push(applicableWithin(activeFrom, activeTo));
  return conditions;
}

/**
 * Conditions for candidates overlapping a source offer's [from, until] window
 * (similar offers). Empty when the source has neither date.
 */
export function buildOverlapConditions(from?: Date | null, until?: Date | null): Condition[] {
  if (!from && !until) return [];
  return buildActiveDateConditions({ activeFrom: from ?? undefined, activeTo: until ?? undefined });
}
