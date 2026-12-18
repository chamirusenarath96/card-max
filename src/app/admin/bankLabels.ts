/**
 * Per-bank labels and chart colours for the admin dashboard.
 *
 * Typed as `Record<Bank, …>` so adding a bank to `BankSchema` fails
 * type-check until every admin map covers it — the admin pages used to keep
 * their own hand-written copies that were easy to miss (spec 091 AC13).
 */
import type { Bank } from "../../../specs/data/offer.schema";

/** Bank names shown in the admin overview, crawler and CI pages. */
export const ADMIN_BANK_LABELS: Record<Bank, string> = {
  commercial_bank: "Commercial Bank",
  sampath_bank: "Sampath Bank",
  hnb: "HNB",
  nations_trust_bank: "Nations Trust Bank",
  amex_ntb: "American Express",
  peoples_bank: "People's Bank",
  bank_of_ceylon: "Bank of Ceylon",
  dfcc_bank: "DFCC Bank",
};

/** Every bank, in display order. */
export const ADMIN_BANKS = Object.keys(ADMIN_BANK_LABELS) as Bank[];

/** Line colours for the 30-day offer trend chart. */
export const BANK_CHART_COLORS: Record<Bank, string> = {
  commercial_bank: "#3b82f6",
  sampath_bank: "#10b981",
  hnb: "#f59e0b",
  nations_trust_bank: "#8b5cf6",
  amex_ntb: "#ef4444",
  peoples_bank: "#ec4899",
  bank_of_ceylon: "#14b8a6",
  dfcc_bank: "#b91c1c",
};

/** Short legend labels for the trend chart. */
export const BANK_SHORT_LABELS: Record<Bank, string> = {
  commercial_bank: "ComBank",
  sampath_bank: "Sampath",
  hnb: "HNB",
  nations_trust_bank: "NTB",
  amex_ntb: "Amex",
  peoples_bank: "People's",
  bank_of_ceylon: "BOC",
  dfcc_bank: "DFCC",
};
