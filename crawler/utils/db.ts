/**
 * Crawler DB utilities — upsert and expire offers
 */
import mongoose from "mongoose";
import { OfferModel } from "../../src/lib/models/offer.model";
import { CrawlerRunModel } from "../../src/lib/models/crawlerRun.model";
import type { ICrawlerRun, ICrawlerBankSummary, ICrawlerRunFailure } from "../../src/lib/models/crawlerRun.model";
import type { OfferInput, Bank } from "../../specs/data/offer.schema";

export async function connectDb(uri: string): Promise<void> {
  await mongoose.connect(uri, { dbName: "card-max" });
  const db = mongoose.connection.db;
  const dbName = db?.databaseName ?? "unknown";
  console.log(`[db] Connected to MongoDB — database: "${dbName}"`);
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
  console.log("[db] Disconnected from MongoDB");
}

export interface UpsertResult {
  inserted: number;
  updated: number;
  skipped: number;
}

// Fields the enrichment pipeline (spec 044) actually derives from — only a
// change to one of these should re-queue the offer for enrichment. Comparing
// against them (rather than blindly re-enriching on every daily re-upsert)
// is what keeps enrichment scoped to "that crawl run's new/changed offers"
// instead of a full sweep of the collection.
const ENRICHMENT_RELEVANT_FIELDS = [
  "title",
  "description",
  "merchant",
  "category",
  "validFrom",
  "validUntil",
] as const;

type EnrichmentRelevantField = (typeof ENRICHMENT_RELEVANT_FIELDS)[number];
type ExistingOfferSnapshot =
  | (Partial<Record<EnrichmentRelevantField, unknown>> & {
      validFromInferred?: boolean;
      validUntilInferred?: boolean;
      applicableWeekdays?: number[];
    })
  | null;

function normalizeForCompare(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Spec 084 AC8: a rolled inferred validUntil (scrapedAt + 7 days, moved every
 * day) or an inferred validFrom (kept at first-seen by $setOnInsert) is not a
 * real change, so it must not re-queue enrichment. applicableDates /
 * applicableWeekdays are deliberately not enrichment-relevant either.
 */
export function needsReEnrichment(existing: ExistingOfferSnapshot, incoming: OfferInput): boolean {
  if (!existing) return true; // brand new offer
  return ENRICHMENT_RELEVANT_FIELDS.some((field) => {
    if (field === "validUntil" && existing.validUntilInferred && incoming.validUntilInferred) return false;
    if (field === "validFrom" && incoming.validFromInferred && existing.validFrom) return false;
    return normalizeForCompare(existing[field]) !== normalizeForCompare(incoming[field]);
  });
}

/**
 * Build the Mongo update for one normalised offer (spec 084).
 * - A bank-provided validFrom is $set; an inferred one (first-seen) is only
 *   written on insert, or when a stored document somehow has none.
 * - A detected weekday rule $sets applicableWeekdays + applicableDates. With
 *   no rule, applicableWeekdays is unset, and applicableDates only when the
 *   crawler wrote it (stored weekday rule) or the offer text changed — so an
 *   enrichment result for unchanged text is never wiped.
 */
export function buildOfferUpdate(
  offer: OfferInput,
  existing: ExistingOfferSnapshot,
  now: Date = new Date(),
): { $set: Record<string, unknown>; $setOnInsert: Record<string, unknown>; $unset?: Record<string, ""> } {
  const { validFrom, validFromInferred, applicableWeekdays, applicableDates, ...rest } = offer;
  const reEnrich = needsReEnrichment(existing, offer);
  const $set: Record<string, unknown> = { ...rest, isExpired: false };
  const $setOnInsert: Record<string, unknown> = { createdAt: now };
  const $unset: Record<string, ""> = {};

  if (!validFromInferred) {
    $set.validFrom = validFrom;
    $set.validFromInferred = false;
  } else if (existing && !existing.validFrom) {
    $set.validFrom = validFrom;
    $set.validFromInferred = true;
  } else {
    $setOnInsert.validFrom = validFrom;
    $setOnInsert.validFromInferred = true;
  }

  if (applicableWeekdays && applicableDates) {
    $set.applicableWeekdays = applicableWeekdays;
    $set.applicableDates = applicableDates;
  } else if (existing) {
    if (existing.applicableWeekdays) $unset.applicableWeekdays = "";
    if (existing.applicableWeekdays || reEnrich) $unset.applicableDates = "";
  }

  if (reEnrich) $set.enrichmentStatus = "pending";

  return Object.keys($unset).length > 0 ? { $set, $setOnInsert, $unset } : { $set, $setOnInsert };
}

/**
 * Upsert a batch of offers for a given bank.
 * Matches on: bank + merchant + title (case-insensitive)
 * Returns counts of inserted/updated/skipped.
 */
export async function upsertOffers(offers: OfferInput[]): Promise<UpsertResult> {
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const offer of offers) {
    try {
      const filter = {
        bank: offer.bank,
        merchant: { $regex: new RegExp(`^${escapeRegex(offer.merchant)}$`, "i") },
        title: { $regex: new RegExp(`^${escapeRegex(offer.title)}$`, "i") },
      };

      // Fail open: if this lookup itself errors, treat the offer as changed
      // so it still gets queued for enrichment rather than silently skipped.
      const existing: ExistingOfferSnapshot = await OfferModel.findOne(filter, {
        title: 1,
        description: 1,
        merchant: 1,
        category: 1,
        validFrom: 1,
        validUntil: 1,
        validFromInferred: 1,
        validUntilInferred: 1,
        applicableWeekdays: 1,
      })
        .lean<NonNullable<ExistingOfferSnapshot>>()
        .catch(() => null);

      const result = await OfferModel.findOneAndUpdate(filter, buildOfferUpdate(offer, existing), {
        upsert: true,
        new: true,
        lean: true,
      });

      if (result) {
        // Check if it was newly inserted (createdAt === updatedAt ~ within 1s)
        const doc = result as { createdAt?: Date; updatedAt?: Date };
        const isNew =
          doc.createdAt && doc.updatedAt &&
          Math.abs(doc.createdAt.getTime() - doc.updatedAt.getTime()) < 1000;
        if (isNew) inserted++;
        else updated++;
      }
    } catch (err) {
      console.error(`[db] Failed to upsert offer: ${offer.title}`, err);
      skipped++;
    }
  }

  return { inserted, updated, skipped };
}

/**
 * Mark all offers for a bank that were NOT in the latest scrape as expired.
 */
export async function expireStaleOffers(
  bank: Bank,
  activeOffers: Array<Pick<OfferInput, "title">>
): Promise<number> {
  const activeTitles = activeOffers.map((o) => o.title);

  const result = await OfferModel.updateMany(
    {
      bank,
      title: { $nin: activeTitles },
      isExpired: false,
    },
    { $set: { isExpired: true } }
  );

  return result.modifiedCount;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Per-bank count of currently active (non-expired) offers, used as the
 * "before this run" baseline for zero-offer failure detection (spec 052).
 */
export async function getActiveOfferCountsByBank(): Promise<Record<string, number>> {
  const rows = await OfferModel.aggregate<{ _id: string; count: number }>([
    { $match: { isExpired: false } },
    { $group: { _id: "$bank", count: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, r.count]));
}

export interface CrawlerRunInput {
  startedAt: Date;
  finishedAt: Date;
  summaries: ICrawlerBankSummary[];
  failures: ICrawlerRunFailure[];
  env?: NodeJS.ProcessEnv;
}

function envNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Shape one crawler run into a `CrawlerRun` document (spec 082 AC1). */
export function buildCrawlerRunRecord({
  startedAt,
  finishedAt,
  summaries,
  failures,
  env = process.env,
}: CrawlerRunInput): ICrawlerRun {
  const sum = (key: "scraped" | "inserted" | "updated" | "expired") =>
    summaries.reduce((s, r) => s + (r[key] ?? 0), 0);
  return {
    githubRunId: envNumber(env.GITHUB_RUN_ID),
    githubRunNumber: envNumber(env.GITHUB_RUN_NUMBER),
    startedAt,
    finishedAt,
    summaries,
    failures,
    totals: {
      scraped: sum("scraped"),
      inserted: sum("inserted"),
      updated: sum("updated"),
      expired: sum("expired"),
      errors: summaries.filter((r) => r.status === "error").length,
      datesInferred: summaries.reduce(
        (s, r) => s + (r.datesInferred?.validFrom ?? 0) + (r.datesInferred?.validUntil ?? 0),
        0,
      ),
      skippedInvalid: summaries.reduce((s, r) => s + (r.skippedInvalid ?? 0), 0),
    },
  };
}

/**
 * Persist the run's per-bank results for the admin dashboard (spec 082).
 * Advisory — logs and swallows any error so it never affects the exit code (AC2).
 */
export async function saveCrawlerRun(input: CrawlerRunInput): Promise<void> {
  try {
    await CrawlerRunModel.create(buildCrawlerRunRecord(input));
    console.log("[db] Saved crawler run record");
  } catch (err) {
    console.warn("[db] Failed to save crawler run record:", err instanceof Error ? err.message : err);
  }
}
