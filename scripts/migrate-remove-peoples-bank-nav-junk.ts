/**
 * Migration: delete People's Bank "offers" already stored in MongoDB that are
 * actually scraped site-navigation/corporate-section headings, not real
 * promotions (issue #232).
 *
 * Background: crawler/scrapers/peoples_bank.ts's last-resort heading fallback
 * (parseViaHeadings) used to scan every <h2>-<h5> on a category page with no
 * requirement that the heading actually describe a promotion. When a category
 * page lacked real offer-card/promotion-card markup, this picked up the site's
 * own boilerplate navigation menu (e.g. "Treasury Information", "Foreign
 * Exchange", "Cards") and stored each as a fake offer — no discount, no
 * description beyond the section name itself, no validity dates. The scraper
 * fix (same issue) adds a denylist plus a requirement that a heading carry at
 * least one genuine offer signal before being kept, so future scrapes won't
 * recreate these. This migration removes the ones already sitting in the DB.
 *
 * ── Idempotency guarantee ──────────────────────────────────────────────────
 * Safety comes from the DATA FILTER, not from the migrations collection record.
 * The filter matches only peoples_bank documents whose merchant name is an
 * exact (case-insensitive) match for a known nav/menu section name. Once
 * deleted, those documents no longer exist → deleteMany matches 0 on any re-run.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Usage: npx tsx scripts/migrate-remove-peoples-bank-nav-junk.ts
 *
 * Requires MONGODB_URI in .env.local or the environment.
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import { fileURLToPath } from "url";
import type { QueryFilter } from "mongoose";
import { connectDb, disconnectDb } from "../crawler/utils/db";
import { OfferModel } from "../src/lib/models/offer.model";
import { KNOWN_NAV_HEADINGS } from "../crawler/scrapers/peoples_bank";
import type { Offer } from "../specs/data/offer.schema";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function main(): Promise<void> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("[migrate] MONGODB_URI is required");
    process.exit(1);
  }

  await connectDb(mongoUri);

  // Filter MUST match only documents in the pre-migration state — peoples_bank
  // offers whose merchant name exactly matches a known nav/menu section name.
  const filter: QueryFilter<Offer> = {
    bank: "peoples_bank",
    merchant: {
      $in: [...KNOWN_NAV_HEADINGS].map((name) => new RegExp(`^${escapeRegex(name)}$`, "i")),
    },
  };

  const total = await OfferModel.countDocuments(filter);
  if (total === 0) {
    console.log("[migrate] 0 records match — already applied or nothing to do.");
    await disconnectDb();
    return;
  }
  console.log(`[migrate] ${total} record(s) to delete`);

  const samples = await OfferModel.find(filter).limit(5).select("bank merchant title").lean();
  samples.forEach((s, i) => console.log(`  ${i + 1}. [${s.bank}] ${s.merchant} — "${s.title}"`));

  const result = await OfferModel.deleteMany(filter);
  console.log(`[migrate] ✅ Deleted ${result.deletedCount} / ${total} record(s)`);

  await disconnectDb();
}

// Only auto-run when executed directly (`tsx scripts/migrate-*.ts`), not when
// imported — lets scripts/migrate-remove-peoples-bank-nav-junk.test.ts import
// and call `main()` itself without a duplicate run.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[migrate] Fatal error:", err);
    process.exit(1);
  });
}
