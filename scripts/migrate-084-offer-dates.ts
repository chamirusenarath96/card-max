/**
 * Migration: backfill required validity dates and weekday rules on stored
 * offers (spec 084 — applicable dates + strict date policy, issue #197).
 *
 * For every offer still missing validFrom/validUntil, or not yet checked for a
 * weekday rule, it applies the crawler's normalisation rules:
 *   1. fill a missing date from the offer's text (`parseDateRange` over
 *      description, then title) — never overwriting a stored date;
 *   2. fallback rule for anything still missing:
 *        validFrom  = createdAt (first-seen), flagged validFromInferred
 *        validUntil = now + 7 days for active offers, updatedAt (last-seen)
 *                     for isExpired offers, flagged validUntilInferred;
 *   3. detect a weekday rule (`parseWeekdayRule`, title + description) and
 *      expand it into applicableWeekdays/applicableDates (capped at now + 365
 *      days). With no rule, existing applicableDates (e.g. from enrichment)
 *      are left untouched.
 *
 * ── Idempotency guarantee ──────────────────────────────────────────────────
 * Safety comes from the DATA, not from the migrations collection record:
 * stored dates are never overwritten, and an offer is only written when the
 * computed values differ from what is stored. After one run every offer has
 * both dates, so a re-run changes nothing (beyond re-expanding an
 * already-stored weekday rule to the same dates).
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Usage:
 *   npx tsx scripts/migrate-084-offer-dates.ts --dry-run   # per-bank counts, no writes
 *   npx tsx scripts/migrate-084-offer-dates.ts
 *
 * Requires MONGODB_URI in .env.local or the environment.
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import { fileURLToPath } from "url";
import { connectDb, disconnectDb } from "../crawler/utils/db";
import { OfferModel } from "../src/lib/models/offer.model";
import { parseDateRange } from "../crawler/utils/parseDateRange";
import { parseWeekdayRule } from "../crawler/utils/parseWeekdayRule";
import { resolveApplicableDates } from "../crawler/utils/resolveApplicableDates";
import { INFERRED_VALID_UNTIL_DAYS } from "../crawler/utils/normalizeOfferDates";

const DAY_MS = 86_400_000;

export interface StoredOffer {
  _id: unknown;
  bank: string;
  title: string;
  description?: string;
  isExpired?: boolean;
  validFrom?: Date | null;
  validUntil?: Date | null;
  applicableWeekdays?: number[] | null;
  applicableDates?: string[] | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

export interface BankCounts {
  total: number;
  fromText: number;
  inferredFrom: number;
  inferredUntil: number;
  weekdayRules: number;
  skipped: number;
}

export interface OfferPlan {
  $set: Record<string, unknown>;
  counts: Omit<BankCounts, "total" | "skipped">;
}

function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function valid(d: Date | null | undefined): Date | undefined {
  return d instanceof Date && !isNaN(d.getTime()) ? d : undefined;
}

function sameArray(a: unknown[] | null | undefined, b: unknown[]): boolean {
  return !!a && a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Pure: compute the $set for one stored offer, or null when nothing changes.
 * Throws when the offer can't be given a valid window (logged and skipped by main()).
 */
export function planOfferDates(doc: StoredOffer, now: Date): OfferPlan | null {
  const $set: Record<string, unknown> = {};
  const counts = { fromText: 0, inferredFrom: 0, inferredUntil: 0, weekdayRules: 0 };

  let validFrom = valid(doc.validFrom);
  let validUntil = valid(doc.validUntil);

  // 1. Text.
  let fromText = false;
  for (const text of [doc.description, doc.title]) {
    if (validFrom && validUntil) break;
    const found = parseDateRange(text, { now });
    if (!validFrom && found.validFrom && !(validUntil && found.validFrom > validUntil)) {
      validFrom = found.validFrom;
      $set.validFrom = validFrom;
      fromText = true;
    }
    if (!validUntil && found.validUntil && !(validFrom && found.validUntil < validFrom)) {
      validUntil = found.validUntil;
      $set.validUntil = validUntil;
      fromText = true;
    }
  }
  if (fromText) counts.fromText = 1;

  // 2. Fallback rule.
  if (!validUntil) {
    const lastSeen = valid(doc.updatedAt);
    let until =
      doc.isExpired && lastSeen
        ? utcMidnight(lastSeen)
        : new Date(utcMidnight(now).getTime() + INFERRED_VALID_UNTIL_DAYS * DAY_MS);
    if (validFrom && until < validFrom) until = validFrom;
    validUntil = until;
    $set.validUntil = validUntil;
    $set.validUntilInferred = true;
    counts.inferredUntil = 1;
  }
  if (!validFrom) {
    const firstSeen = valid(doc.createdAt);
    let from = firstSeen ? utcMidnight(firstSeen) : utcMidnight(now);
    if (from > validUntil) from = validUntil;
    validFrom = from;
    $set.validFrom = validFrom;
    $set.validFromInferred = true;
    counts.inferredFrom = 1;
  }
  if (validUntil < validFrom) {
    throw new Error(`validUntil ${validUntil.toISOString()} is before validFrom ${validFrom.toISOString()}`);
  }

  // 3. Weekday rule.
  const ruleText = [doc.title, doc.description].filter(Boolean).join(" ");
  const weekdays = parseWeekdayRule(ruleText);
  if (weekdays) {
    const dates = resolveApplicableDates(ruleText, validFrom, validUntil, { weekdays, now });
    if (dates) {
      counts.weekdayRules = 1;
      if (!sameArray(doc.applicableWeekdays, weekdays)) $set.applicableWeekdays = weekdays;
      if (!sameArray(doc.applicableDates, dates)) $set.applicableDates = dates;
    }
  }

  return Object.keys($set).length > 0 ? { $set, counts } : null;
}

/** Documents that may need work: a missing date, or no stored weekday rule yet (re-checked, written only on change). */
export const MIGRATION_FILTER = {
  $or: [
    { validFrom: null },
    { validUntil: null },
    { applicableWeekdays: { $exists: false } },
  ],
};

export async function main(argv: string[] = process.argv.slice(2), now: Date = new Date()): Promise<void> {
  const dryRun = argv.includes("--dry-run");
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("[migrate] MONGODB_URI is required");
    process.exit(1);
  }

  await connectDb(mongoUri);

  const docs = (await OfferModel.find(MIGRATION_FILTER)
    .select("bank title description isExpired validFrom validUntil applicableWeekdays applicableDates createdAt updatedAt")
    .lean()) as unknown as StoredOffer[];

  const perBank: Record<string, BankCounts> = {};
  const operations: Array<{ updateOne: { filter: { _id: unknown }; update: { $set: Record<string, unknown> } } }> = [];
  const skippedIds: string[] = [];

  for (const doc of docs) {
    const bank = (perBank[doc.bank] ??= {
      total: 0,
      fromText: 0,
      inferredFrom: 0,
      inferredUntil: 0,
      weekdayRules: 0,
      skipped: 0,
    });
    try {
      const plan = planOfferDates(doc, now);
      if (!plan) continue;
      bank.total++;
      bank.fromText += plan.counts.fromText;
      bank.inferredFrom += plan.counts.inferredFrom;
      bank.inferredUntil += plan.counts.inferredUntil;
      bank.weekdayRules += plan.counts.weekdayRules;
      operations.push({ updateOne: { filter: { _id: doc._id }, update: { $set: plan.$set } } });
    } catch (err) {
      bank.skipped++;
      skippedIds.push(String(doc._id));
      console.warn(`[migrate] skipping ${String(doc._id)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`[migrate] ${docs.length} offer(s) checked, ${operations.length} to update${dryRun ? " (dry run)" : ""}`);
  console.table(perBank);
  if (skippedIds.length > 0) console.warn(`[migrate] ${skippedIds.length} offer(s) skipped: ${skippedIds.join(", ")}`);

  if (dryRun || operations.length === 0) {
    if (operations.length === 0) console.log("[migrate] nothing to do — already applied.");
    await disconnectDb();
    return;
  }

  // _id is the stored ObjectId (lean docs); the Offer type models it as a string.
  const result = await OfferModel.bulkWrite(operations as unknown as Parameters<typeof OfferModel.bulkWrite>[0]);
  console.log(`[migrate] ✅ Updated ${result.modifiedCount} / ${operations.length} offer(s)`);

  const stillMissing = await OfferModel.countDocuments({ $or: [{ validFrom: null }, { validUntil: null }] });
  console.log(`[migrate] offers still missing a date: ${stillMissing}`);

  await disconnectDb();
}

// Only auto-run when executed directly, not when imported by the test.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[migrate] Fatal error:", err);
    process.exit(1);
  });
}
