/**
 * Migration: delete People's Bank "offers" that are the site's cookie-consent
 * banner or the installments page's "General Merchants" section heading
 * (spec 102). Both were ingested by the heading fallback in
 * crawler/scrapers/peoples_bank.ts before spec 102 added them to the denylist
 * and added the cookie-banner text check. The spec 094 migration
 * (migrate-remove-peoples-bank-nav-junk.ts) is already recorded as applied,
 * so it will not run again with the extended denylist; this one covers them.
 *
 * Seen live on 2026-12-18:
 *   - "Your Privacy is Important to Us" — "We use cookies to enhance your browsing experience…"
 *   - "General Merchants" — "Solar / Electronics / Mobile Phones / Jewellery / …"
 *
 * ── Idempotency guarantee ──────────────────────────────────────────────────
 * Safety comes from the DATA FILTER: only peoples_bank documents whose merchant
 * is exactly one of the two headings, or whose description is cookie-banner
 * copy. Once deleted, deleteMany matches 0 on any re-run.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Usage: npx tsx scripts/migrate-remove-peoples-bank-cookie-junk.ts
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
import type { Offer } from "../specs/data/offer.schema";

export const JUNK_MERCHANTS = ["Your Privacy is Important to Us", "General Merchants"];
export const COOKIE_BANNER_DESCRIPTION_RE = /\b(we use cookies|cookie preferences|accept all cookies)\b/i;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildFilter(): QueryFilter<Offer> {
  return {
    bank: "peoples_bank",
    $or: [
      { merchant: { $in: JUNK_MERCHANTS.map((m) => new RegExp(`^${escapeRegex(m)}$`, "i")) } },
      { description: COOKIE_BANNER_DESCRIPTION_RE },
    ],
  };
}

export async function main(): Promise<void> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("[migrate] MONGODB_URI is required");
    process.exit(1);
  }

  await connectDb(mongoUri);

  const filter = buildFilter();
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

// Only auto-run when executed directly, not when imported by the test.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[migrate] Fatal error:", err);
    process.exit(1);
  });
}
