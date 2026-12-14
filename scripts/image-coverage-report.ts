/**
 * Image coverage audit (spec 086 Part 1) — READ-ONLY.
 *
 * For every active (isExpired: false) offer, reports per bank: total, how many
 * have no `merchantLogoUrl`, how many have a URL that is broken (non-2xx or
 * > 5 s), and a per-cause breakdown of every image-less or broken offer:
 *
 *   bank_publishes_none — the bank deliberately stores no image (amex_ntb)
 *   no_url_scraped      — the scraper produced no image URL
 *   url_broken          — stored URL fails HEAD (or ranged GET) / times out
 *   generic_site_image  — the same URL is used by ≥ 5 distinct merchants of
 *                         one bank (a site-wide og:image, not a merchant image)
 *
 * Prints a Markdown table and writes image-coverage-report.json (gitignored).
 * Performs no database writes — only OfferModel.find().
 *
 * Usage: npx tsx scripts/image-coverage-report.ts
 * Requires MONGODB_URI in .env.local or the environment.
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import fs from "node:fs";
import { fileURLToPath } from "url";
import { connectDb, disconnectDb } from "../crawler/utils/db";
import { OfferModel } from "../src/lib/models/offer.model";

export const CAUSES = [
  "bank_publishes_none",
  "no_url_scraped",
  "url_broken",
  "generic_site_image",
] as const;
export type Cause = (typeof CAUSES)[number];

/** Banks whose scraper intentionally stores no image (see amex.ts / migrate-clear-amex-calendar-logos). */
export const BANKS_PUBLISHING_NO_IMAGES = new Set(["amex_ntb"]);
export const GENERIC_IMAGE_MIN_MERCHANTS = 5;
export const URL_CHECK_TIMEOUT_MS = 5000;

export interface CoverageOffer {
  bank: string;
  merchant: string;
  merchantLogoUrl?: string | null;
}

export interface BankCoverage {
  bank: string;
  total: number;
  missing: number;
  missingPct: number;
  broken: number;
  brokenPct: number;
  causes: Record<Cause, number>;
}

export type UrlChecker = (url: string) => Promise<boolean>;

const pct = (n: number, total: number) => (total === 0 ? 0 : Math.round((n / total) * 1000) / 10);

/** HEAD the URL; if HEAD is rejected (405/403/501), retry as GET with Range: bytes=0-0. */
export async function checkUrl(url: string, timeoutMs = URL_CHECK_TIMEOUT_MS): Promise<boolean> {
  const attempt = async (init: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal, redirect: "follow" });
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const head = await attempt({ method: "HEAD" });
    if (head.ok) return true;
    if (![403, 405, 501].includes(head.status)) return false;
    const get = await attempt({ method: "GET", headers: { Range: "bytes=0-0" } });
    return get.ok; // 200 or 206
  } catch {
    return false;
  }
}

async function checkAll(urls: string[], checker: UrlChecker, concurrency = 10): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, async () => {
    while (i < urls.length) {
      const url = urls[i++]!;
      results.set(url, await checker(url));
    }
  });
  await Promise.all(workers);
  return results;
}

/** Pure aggregation — exported for unit tests. */
export async function buildCoverageReport(
  offers: CoverageOffer[],
  checker: UrlChecker = checkUrl,
): Promise<BankCoverage[]> {
  // URL → distinct merchants, per bank (for generic_site_image detection)
  const merchantsByBankUrl = new Map<string, Set<string>>();
  const distinctUrls = new Set<string>();
  for (const o of offers) {
    const url = o.merchantLogoUrl?.trim();
    if (!url) continue;
    distinctUrls.add(url);
    const key = `${o.bank}\u0000${url}`;
    const set = merchantsByBankUrl.get(key) ?? new Set<string>();
    set.add(o.merchant.toLowerCase().trim());
    merchantsByBankUrl.set(key, set);
  }
  const reachable = await checkAll([...distinctUrls], checker);

  const byBank = new Map<string, BankCoverage>();
  for (const o of offers) {
    let row = byBank.get(o.bank);
    if (!row) {
      row = {
        bank: o.bank,
        total: 0,
        missing: 0,
        missingPct: 0,
        broken: 0,
        brokenPct: 0,
        causes: { bank_publishes_none: 0, no_url_scraped: 0, url_broken: 0, generic_site_image: 0 },
      };
      byBank.set(o.bank, row);
    }
    row.total++;
    const url = o.merchantLogoUrl?.trim();
    if (!url) {
      row.missing++;
      row.causes[BANKS_PUBLISHING_NO_IMAGES.has(o.bank) ? "bank_publishes_none" : "no_url_scraped"]++;
      continue;
    }
    const isBroken = reachable.get(url) === false;
    if (isBroken) row.broken++;
    const isGeneric =
      (merchantsByBankUrl.get(`${o.bank}\u0000${url}`)?.size ?? 0) >= GENERIC_IMAGE_MIN_MERCHANTS;
    if (isGeneric) row.causes.generic_site_image++;
    else if (isBroken) row.causes.url_broken++;
  }

  return [...byBank.values()]
    .map((r) => ({ ...r, missingPct: pct(r.missing, r.total), brokenPct: pct(r.broken, r.total) }))
    .sort((a, b) => a.bank.localeCompare(b.bank));
}

export function formatMarkdown(rows: BankCoverage[]): string {
  const header =
    "| Bank | Active | Missing URL | Broken URL | bank_publishes_none | no_url_scraped | url_broken | generic_site_image |\n" +
    "|------|-------:|------------:|-----------:|-------:|-------:|-------:|-------:|";
  const lines = rows.map(
    (r) =>
      `| ${r.bank} | ${r.total} | ${r.missing} (${r.missingPct}%) | ${r.broken} (${r.brokenPct}%) | ` +
      CAUSES.map((c) => r.causes[c]).join(" | ") +
      " |",
  );
  return [header, ...lines].join("\n");
}

export async function main(): Promise<void> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("[image-coverage] MONGODB_URI is required");
    process.exit(1);
  }
  await connectDb(mongoUri);
  try {
    const offers = await OfferModel.find({ isExpired: false })
      .select("bank merchant merchantLogoUrl")
      .lean<CoverageOffer[]>();
    console.log(`[image-coverage] checking ${offers.length} active offers…`);
    const rows = await buildCoverageReport(offers);
    console.log(formatMarkdown(rows));
    fs.writeFileSync(
      "image-coverage-report.json",
      JSON.stringify({ generatedAt: new Date().toISOString(), banks: rows }, null, 2),
    );
    console.log("[image-coverage] wrote image-coverage-report.json");
  } finally {
    await disconnectDb();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[image-coverage] Fatal error:", err);
    process.exit(1);
  });
}
