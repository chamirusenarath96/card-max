import type { OfferType } from "../../../specs/data/offer.schema";

export const CATEGORY_LABELS: Record<string, string> = {
  dining: "Dining",
  shopping: "Shopping",
  travel: "Travel",
  homecare: "Home Care",
  fuel: "Fuel",
  groceries: "Groceries",
  entertainment: "Entertainment",
  wellness: "Wellness",
  healthcare: "Healthcare",
  installments: "Installments",
  online: "Online",
  other: "Other",
};

/** User-facing label shown in the badge for each offer type */
export const OFFER_TYPE_BADGE_LABEL: Record<OfferType, string> = {
  percentage:   "OFF",
  cashback:     "CASHBACK",
  bogo:         "BUY 1 GET 1",
  installment:  "INSTALLMENT",
  fixed_amount: "FIXED OFF",
  points:       "POINTS",
  free_item:    "FREE ITEM",
  other:        "SPECIAL OFFER",
};

export type CardSize = "compact" | "default" | "expanded";

/**
 * Returns a human-readable validity period string for an offer.
 *
 * - Both dates present: "15 Nov – 31 Dec 2026" (omits year on `from` if same year)
 * - Only validFrom:    "From 15 Nov 2026"
 * - Only validUntil:  "Until 31 Dec 2026"
 * - Neither:          null
 */
export function formatValidityPeriod(
  validFrom?: Date | string | null,
  validUntil?: Date | string | null,
): string | null {
  const from = validFrom ? new Date(validFrom) : null;
  const until = validUntil ? new Date(validUntil) : null;
  if (from && isNaN(from.getTime())) return null;
  if (until && isNaN(until.getTime())) return null;

  function fmt(d: Date, includeYear: boolean): string {
    return d.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      ...(includeYear ? { year: "numeric" } : {}),
    });
  }

  if (from && until) {
    const sameYear = from.getFullYear() === until.getFullYear();
    return `${fmt(from, !sameYear)} – ${fmt(until, true)}`;
  }
  if (from) return `From ${fmt(from, true)}`;
  if (until) return `Until ${fmt(until, true)}`;
  return null;
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Human-readable weekday rule (spec 084).
 *   [2] → "Every Tuesday"; [0,6] → "Weekends"; [1..5] → "Weekdays";
 *   [1,2,3,4] → "Mon–Thu"; [0,5,6] → "Fri–Sun" (runs wrap Sat→Sun);
 *   [1,3] → "Mon & Wed"; [1,3,5] → "Mon, Wed & Fri".
 * Returns null for an empty or all-7-days list.
 */
export function formatWeekdayRule(days?: number[] | null): string | null {
  if (!days) return null;
  const set = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (set.length === 0 || set.length === 7) return null;
  if (set.length === 1) return `Every ${WEEKDAY_LONG[set[0]!]}`;
  const key = set.join(",");
  if (key === "0,6") return "Weekends";
  if (key === "1,2,3,4,5") return "Weekdays";

  // Contiguous runs, treating the week as circular (Sat → Sun).
  const has = new Set(set);
  const runs: number[][] = [];
  const visited = new Set<number>();
  for (const d of set) {
    if (visited.has(d) || has.has((d + 6) % 7)) continue; // not a run start
    const run: number[] = [];
    let cur = d;
    while (has.has(cur) && !visited.has(cur)) {
      run.push(cur);
      visited.add(cur);
      cur = (cur + 1) % 7;
    }
    runs.push(run);
  }
  if (runs.length === 1 && runs[0]!.length >= 3) {
    const run = runs[0]!;
    return `${WEEKDAY_SHORT[run[0]!]}–${WEEKDAY_SHORT[run[run.length - 1]!]}`;
  }
  const names = set.map((d) => WEEKDAY_SHORT[d]!);
  return names.length === 2 ? `${names[0]} & ${names[1]}` : `${names.slice(0, -1).join(", ")} & ${names.at(-1)}`;
}

export interface OfferValidityFields {
  validFrom?: Date | string | null;
  validUntil?: Date | string | null;
  validFromInferred?: boolean;
  validUntilInferred?: boolean;
  applicableWeekdays?: number[];
}

/**
 * Validity text that respects the spec 084 inferred flags:
 * an inferred start date is omitted, and an inferred end date (a rolling
 * crawler heartbeat, not a bank promise) reads "Ongoing".
 */
export function formatOfferValidity(offer: OfferValidityFields): string | null {
  const from = offer.validFromInferred ? null : offer.validFrom;
  if (offer.validUntilInferred) {
    const fromText = formatValidityPeriod(from, null);
    return fromText ? `${fromText} · Ongoing` : "Ongoing";
  }
  return formatValidityPeriod(from, offer.validUntil);
}

/**
 * Weekday rule combined with the validity text, e.g.
 * "Every Tuesday · until 31 Oct 2026", "Weekends · 1 – 21 Aug 2026".
 * Null when the offer has no weekday rule.
 */
export function formatWeekdayValidity(offer: OfferValidityFields): string | null {
  const rule = formatWeekdayRule(offer.applicableWeekdays);
  if (!rule) return null;
  const validity = formatOfferValidity(offer);
  if (!validity) return rule;
  const lowered = /^(Until|From) /.test(validity) ? validity[0]!.toLowerCase() + validity.slice(1) : validity;
  return `${rule} · ${lowered}`;
}

/** Expiry badge info; null for an inferred validUntil (no "Expires soon" for a heartbeat date). */
export function getExpiryInfo(
  validUntil?: Date | string,
  validUntilInferred?: boolean,
): { label: string; isExpired: boolean } | null {
  if (!validUntil || validUntilInferred) return null;
  const date = validUntil instanceof Date ? validUntil : new Date(validUntil);
  if (isNaN(date.getTime())) return null;
  const now = new Date();
  const daysUntil = Math.floor((date.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  if (daysUntil < 0) return { label: "Expired", isExpired: true };
  if (daysUntil <= 7) return { label: "Expires soon", isExpired: false };
  return null;
}

/**
 * Returns the badge label for an offer.
 * Percentage prefix is only shown for `percentage` and `cashback` types
 * with a meaningful positive value — avoids showing "0% INSTALLMENT" etc.
 *
 * Edge case: `offerType === "percentage"` with `discountPercentage === 0` means
 * the offer was misclassified by an older scraper (e.g. "0% installments for 6 months"
 * before the generalised installment regex landed). Treat it as an installment offer
 * so the badge shows "INSTALLMENT" instead of "OFF".
 */
export function getBadgeLabel(offerType: OfferType, discountPercentage?: number): string {
  // Legacy mis-classification: percentage type with 0% → really an installment offer
  if (offerType === "percentage" && discountPercentage === 0) {
    return OFFER_TYPE_BADGE_LABEL["installment"];
  }

  const base = OFFER_TYPE_BADGE_LABEL[offerType];
  if (
    (offerType === "percentage" || offerType === "cashback") &&
    discountPercentage !== undefined &&
    discountPercentage !== null &&
    discountPercentage > 0
  ) {
    return `${discountPercentage}% ${base}`;
  }
  return base;
}
