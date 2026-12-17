/**
 * Home-page offer-list heading (spec 096).
 *
 * The bank name comes from `BANK_METADATA`, the single source of truth for bank
 * display names. The page used to keep its own hard-coded label map, which had
 * no `peoples_bank` entry, so a People's Bank filter showed "Bank Offers" and
 * looked as if it had been ignored. Deriving the name here keeps every bank in
 * `BankSchema` covered automatically.
 */
import { BANK_METADATA, BankSchema } from "../../../specs/data/offer.schema";

export interface OfferListHeadingInput {
  /** Free-text search query, if any. */
  q?: string;
  /** Selected bank enum values from the URL. */
  banks: string[];
  /** Whether any filter (bank, category, type, dates, sort, expired) is active. */
  hasActiveFilters: boolean;
}

/** Display name for a bank enum value, or `undefined` when the value is not a known bank. */
export function bankDisplayName(bank: string): string | undefined {
  const parsed = BankSchema.safeParse(bank);
  return parsed.success ? BANK_METADATA[parsed.data].displayName : undefined;
}

export function offerListHeading({ q, banks, hasActiveFilters }: OfferListHeadingInput): string {
  if (q) return `Results for "${q}"`;
  if (banks.length === 1) {
    const name = bankDisplayName(banks[0]!);
    if (name) return `${name} Offers`;
  }
  return hasActiveFilters ? "Filtered Offers" : "All Offers";
}
