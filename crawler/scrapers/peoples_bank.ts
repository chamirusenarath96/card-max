/**
 * People's Bank (peoplesbank.lk) credit card offer scraper
 * Spec: specs/features/011-new-banks.md
 * Request limits / timing: specs/features/096-peoples-bank-fetch-timeouts.md
 *
 * Strategy: Iterate over credit card category pages at
 * /promotion-category/{slug}/?cardType=credit_card and parse
 * <article class="offer-card"> tiles. Each tile has:
 *   - <div class="discount-badge"> for discount percentage
 *   - <div class="promo-short"> for merchant name
 *   - <span class="merchant-name"> for offer description
 *   - <a href> in .offer-image for the detail page link
 *   - <img> in .offer-image for the merchant logo
 *
 * NOTE: The site embeds staff-directory popups (sgpb-main-popup-data-container)
 * on every page containing Tamil/Sinhala-script manager names in <h2> elements.
 * These are stripped before any parsing to prevent junk data ingestion.
 *
 * WAF: the site sits behind an F5 BIG-IP firewall that answers cloud IPs
 * (GitHub Actions runners included) with a "Request Rejected" page and HTTP
 * 200. Those pages are detected and the request retried through the scraping
 * proxy (spec 102) rather than parsed as an empty listing.
 *
 * Returns [] on any error without throwing.
 */
import { ScrapedOfferSchema, type ScrapedOffer } from "../../specs/data/offer.schema";
import { fetchHtml, FetchTimeoutError, sleep } from "../utils/http";
import { parseDiscount } from "../utils/parseDiscount";
import { htmlToStructuredText } from "../utils/htmlText";
import { truncateDescription } from "../utils/truncate";
import { fetchHtmlWithProxyFallback } from "../utils/proxyFetch";

const BASE_URL = "https://www.peoplesbank.lk";

const CATEGORIES: Array<{ slug: string; defaultCategory: ScrapedOffer["category"] }> = [
  { slug: "promotion-category/restaurants", defaultCategory: "dining" },
  { slug: "promotion-category/supermarkets", defaultCategory: "groceries" },
  { slug: "promotion-category/leisure", defaultCategory: "entertainment" },
  { slug: "promotion-category/online-stores", defaultCategory: "online" },
  { slug: "promotion-category/home-care-electronics", defaultCategory: "homecare" },
  { slug: "promotion-category/travel", defaultCategory: "travel" },
  { slug: "promotion-category/auto-mobile", defaultCategory: "other" },
  { slug: "installments", defaultCategory: "other" },
];

const MONTH_MAP: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4,
  may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4,
  jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** Tamil Unicode block: U+0B80–U+0BFF; Sinhala block: U+0D80–U+0DFF */
const NON_LATIN_SCRIPT_RE = /[஀-௿඀-෿ऀ-ॿ]/;

/**
 * Known peoplesbank.lk site-navigation/corporate-section headings (issue #232).
 * These appear as plain <h2>-<h5> boilerplate in the page's header/nav/footer
 * chrome on every page (promotion category pages included), so when a category
 * page lacks real offer-card/promotion-card markup, the last-resort heading
 * fallback (parseViaHeadings) would otherwise ingest these as fake "offers" —
 * no discount, no description, no validity, just a repeated section name.
 * Matched case-insensitively against the trimmed heading text.
 */
export const KNOWN_NAV_HEADINGS = new Set([
  "support & security",
  "digital wallet",
  "business digital banking",
  "personal digital banking",
  "merchant & payments",
  "cards",
  "treasury information",
  "treasury",
  "primary dealer unit",
  "investment banking unit",
  "foreign exchange",
  "foreign currency",
  "overseas customer services",
  "personal banking",
  "corporate banking",
  "sme banking",
  "about us",
  "contact us",
  "branch locator",
  "careers",
  "investor relations",
  "privacy policy",
  "terms of use",
  "sitemap",
  // Spec 102: cookie-consent banner heading and the installments page's
  // merchant-group section heading — neither is a promotion.
  "your privacy is important to us",
  "general merchants",
]);

/**
 * Cookie-consent banner copy (spec 102). A heading followed by this text is
 * the site's cookie banner, whatever its heading says.
 */
const COOKIE_BANNER_RE = /\b(we use cookies|cookie preferences|accept all cookies)\b/i;

/** True when `text` is cookie-consent banner copy rather than offer text. */
export function isCookieBannerText(text: string | undefined): boolean {
  return !!text && COOKIE_BANNER_RE.test(text);
}

/**
 * The F5 BIG-IP "Request Rejected" page (spec 102). It arrives with HTTP 200,
 * so `fetchHtml` does not throw; without this check the scraper parsed it as a
 * listing with no offers (2026-12-17: 0 offers from every category).
 */
const WAF_BLOCK_RE = /<title>\s*Request Rejected\s*<\/title>|The requested URL was rejected/i;

export function isWafBlockPage(html: string): boolean {
  return WAF_BLOCK_RE.test(html);
}

/** Thrown when a response is the WAF block page rather than real content. */
export class WafBlockedError extends Error {
  constructor(url: string, via: string) {
    super(`WAF block page ("Request Rejected") from ${url} via ${via}`);
    this.name = "WafBlockedError";
  }
}

/**
 * Request limits (spec 096 / issue #225). A run on 2026-12-10 spent ~27 minutes
 * in this scraper: detail-page fetches ran sequentially *between* category
 * listings at ~9s each, then the site started dropping connections and the
 * last 5 categories failed outright. These limits bound the scraper's share of
 * the crawler job and make sure every listing page is tried before any
 * optional detail-page work.
 */
export interface PeoplesBankLimits {
  /** Per-request timeout for a category listing page. */
  categoryTimeoutMs: number;
  /** Total attempts per category listing page (1 = no retry). */
  categoryMaxAttempts: number;
  /** Backoff before retry N is `categoryRetryBackoffMs * N`. */
  categoryRetryBackoffMs: number;
  /** Per-request timeout for an offer detail page. */
  detailTimeoutMs: number;
  /** Stop all detail-page enrichment after this many consecutive failures. */
  detailMaxConsecutiveFailures: number;
  /** Total wall-clock budget for the detail-page enrichment phase. */
  detailBudgetMs: number;
}

export const DEFAULT_LIMITS: PeoplesBankLimits = {
  categoryTimeoutMs: 30_000,
  categoryMaxAttempts: 3,
  categoryRetryBackoffMs: 3_000,
  detailTimeoutMs: 15_000,
  detailMaxConsecutiveFailures: 3,
  detailBudgetMs: 6 * 60_000,
};

/** Log a request taking longer than this as SLOW so a stall names its URL. */
const SLOW_REQUEST_MS = 10_000;

interface ListedOffer {
  raw: Partial<ScrapedOffer>;
  listingUrl: string;
}

export async function scrape(overrides: Partial<PeoplesBankLimits> = {}): Promise<ScrapedOffer[]> {
  const limits: PeoplesBankLimits = { ...DEFAULT_LIMITS, ...overrides };
  const scrapeStart = Date.now();
  console.log("[peoples_bank] Starting scrape…");

  // ── Phase 1: every category listing page (with retry) ──────────────────────
  const listed: ListedOffer[] = [];
  const seenTitles = new Set<string>();
  const failedCategories: string[] = [];

  for (const { slug, defaultCategory } of CATEGORIES) {
    const url = `${BASE_URL}/${slug}/?cardType=credit_card`;
    try {
      const html = await fetchCategoryWithRetry(url, slug, limits);
      const parsed = parseOfferCards(html, url, defaultCategory);
      console.log(`[peoples_bank] ${slug}: found ${parsed.length} offers`);

      for (const raw of parsed) {
        const key = `${raw.merchant}|${raw.title}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        listed.push({ raw, listingUrl: url });
      }
    } catch (err) {
      failedCategories.push(slug);
      console.error(`[peoples_bank] Failed to scrape "${slug}":`, describeError(err));
    }

    await sleep(1000);
  }

  // ── Phase 2: optional detail-page validity enrichment (bounded) ────────────
  await enrichDetailPages(listed, limits);

  // ── Validate ────────────────────────────────────────────────────────────────
  const allOffers: ScrapedOffer[] = [];
  for (const { raw } of listed) {
    const result = ScrapedOfferSchema.safeParse(raw);
    if (result.success) {
      allOffers.push(result.data);
    } else {
      console.warn("[peoples_bank] Offer failed validation:", result.error.flatten());
    }
  }

  if (failedCategories.length > 0) {
    console.warn(
      `[peoples_bank] WARNING: ${failedCategories.length}/${CATEGORIES.length} categories failed after ` +
        `${limits.categoryMaxAttempts} attempt(s): ${failedCategories.join(", ")}`,
    );
  }
  console.log(
    `[peoples_bank] Scraped ${allOffers.length} valid offers in ${Date.now() - scrapeStart}ms`,
  );
  return allOffers;
}

/**
 * Fetch one category listing page, retrying transient failures (timeouts,
 * network errors, HTTP 429/5xx) with linear backoff — the spec 038 pattern.
 * Non-transient failures (e.g. HTTP 404) throw immediately.
 */
async function fetchCategoryWithRetry(
  url: string,
  slug: string,
  limits: PeoplesBankLimits,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= limits.categoryMaxAttempts; attempt++) {
    try {
      return await timedFetch(url, `category ${slug}`, limits.categoryTimeoutMs);
    } catch (err) {
      lastErr = err;
      if (!isRetryableError(err) || attempt === limits.categoryMaxAttempts) break;
      const backoff = limits.categoryRetryBackoffMs * attempt;
      console.warn(
        `[peoples_bank] category ${slug} attempt ${attempt}/${limits.categoryMaxAttempts} failed ` +
          `(${describeError(err)}), retrying in ${backoff}ms…`,
      );
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/**
 * Fetch each listed offer's own detail page to recover a `Validity: Till …`
 * line when the listing pass found no `validUntil`. Runs strictly after all
 * listings, sequentially, and stops early when the wall-clock budget is spent
 * or the site fails `detailMaxConsecutiveFailures` times in a row. Skipped
 * offers keep their other fields; spec 084's date normalisation fills the gap.
 */
async function enrichDetailPages(listed: ListedOffer[], limits: PeoplesBankLimits): Promise<void> {
  const candidates = listed.filter(
    ({ raw, listingUrl }) => !raw.validUntil && isFetchableDetailUrl(raw.sourceUrl, listingUrl),
  );
  if (candidates.length === 0) return;

  const phaseStart = Date.now();
  let consecutiveFailures = 0;
  let fetched = 0;
  let failed = 0;
  let stopReason: string | undefined;

  for (const { raw } of candidates) {
    if (Date.now() - phaseStart >= limits.detailBudgetMs) {
      stopReason = `time budget of ${limits.detailBudgetMs}ms exhausted`;
      break;
    }
    if (consecutiveFailures >= limits.detailMaxConsecutiveFailures) {
      stopReason = `${consecutiveFailures} consecutive detail-page failures`;
      break;
    }

    fetched++;
    if (await enrichWithDetailPageValidity(raw, limits)) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
      failed++;
    }
  }

  const skipped = candidates.length - fetched;
  console.log(
    `[peoples_bank] detail pages: ${fetched - failed} ok, ${failed} failed, ${skipped} skipped ` +
      `of ${candidates.length} in ${Date.now() - phaseStart}ms`,
  );
  if (stopReason) {
    console.warn(
      `[peoples_bank] WARNING: stopped detail-page enrichment early (${stopReason}); ` +
        `${skipped} offer(s) kept without a detail-page validity date`,
    );
  }
}

/** True when `sourceUrl` is a distinct, fetchable detail page (not the listing page itself). */
function isFetchableDetailUrl(sourceUrl: string | undefined, listingUrl: string): boolean {
  return !!sourceUrl && sourceUrl.startsWith("http") && sourceUrl !== listingUrl;
}

/**
 * Fetch an offer's own detail page (`sourceUrl`) and recover its `Validity: Till
 * <date> ((<condition>))` line when the listing-page pass didn't yield a date.
 * Mutates `raw` in place; any fetch/parse failure is caught and logged so the
 * offer's other fields still make it through unaffected (AC6).
 * Returns false when the fetch failed.
 */
async function enrichWithDetailPageValidity(
  raw: Partial<ScrapedOffer>,
  limits: PeoplesBankLimits,
): Promise<boolean> {
  try {
    const html = await timedFetch(raw.sourceUrl!, "detail", limits.detailTimeoutMs);
    const text = cleanText(preprocessHtml(html));
    const { validUntil, condition } = extractDates(text);

    if (validUntil) raw.validUntil = validUntil;
    if (condition) {
      // Spec 083: truncate *after* the condition is appended so the combined text stays ≤ 2000
      raw.description = truncateDescription(raw.description ? `${raw.description} (${condition})` : `(${condition})`);
    }
    return true;
  } catch (err) {
    console.warn(`[peoples_bank] Detail-page fetch failed for ${raw.sourceUrl}:`, describeError(err));
    return false;
  }
}

/**
 * `fetchHtml` with a per-request timeout and latency logging, so a slow
 * request is named in the log instead of showing up as an unexplained gap.
 * A direct response that is the WAF block page is retried through the
 * scraping proxy (spec 102); a block page from the proxy too is an error.
 */
async function timedFetch(url: string, label: string, timeoutMs: number): Promise<string> {
  const started = Date.now();
  try {
    let html = await fetchHtml(url, undefined, { timeoutMs });
    if (isWafBlockPage(html)) {
      // Only the block page goes to the proxy; timeouts and 5xx keep the
      // spec 096 direct-retry path. Throws when no proxy is configured.
      const blocked = new WafBlockedError(url, "direct fetch");
      html = await fetchHtmlWithProxyFallback(url, "peoples_bank", () => Promise.reject(blocked));
      if (isWafBlockPage(html)) throw new WafBlockedError(url, "proxy");
    }
    const ms = Date.now() - started;
    const slow = ms >= SLOW_REQUEST_MS ? " SLOW" : "";
    console.log(`[peoples_bank] ${label} ${url} ok in ${ms}ms${slow}`);
    return html;
  } catch (err) {
    console.warn(
      `[peoples_bank] ${label} ${url} failed after ${Date.now() - started}ms: ${describeError(err)}`,
    );
    throw err;
  }
}

/** Timeouts, network-level failures and HTTP 429/5xx are worth retrying; other HTTP errors are not. */
export function isRetryableError(err: unknown): boolean {
  if (err instanceof FetchTimeoutError) return true;
  // Blocked by the WAF (or blocked with no proxy to fall back to): asking again
  // from the same IP gets the same page (spec 102).
  if (err instanceof WafBlockedError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/no proxy provider is configured|WAF block page/.test(msg)) return false;
  const http = msg.match(/^HTTP (\d{3})\b/);
  if (!http) return true; // undici "fetch failed", ECONNRESET, etc.
  const status = Number(http[1]);
  return status === 429 || status >= 500;
}

/**
 * Error message plus undici's `cause` code — "fetch failed" alone (all the
 * 2026-12-10 log showed) does not say whether it was a reset, DNS or timeout.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    return `${err.message} (cause: ${code ?? cause.message})`;
  }
  return err.message;
}

// ── Parsers ──────────────────────────────────────────────────────────────────

/**
 * Pre-process HTML before any parsing:
 * 1. Strip HTML comments
 * 2. Strip staff-directory popup modals (sgpb-main-popup-data-container divs)
 *    which embed Tamil/Sinhala-script manager profiles on every page.
 */
function preprocessHtml(html: string): string {
  // Strip HTML comments
  let cleaned = html.replace(/<!--[\s\S]*?-->/g, "");

  // Strip SG Popup Builder popup containers — these hold staff directory content
  // with Tamil names that would otherwise pollute heading-based parsing
  cleaned = cleaned.replace(
    /<div[^>]+class="[^"]*sgpb-main-popup-data-container[^"]*"[^>]*>[\s\S]*?<\/div>\s*(?=<div|$)/gi,
    ""
  );

  // Strip site-wide navigation chrome (header/nav/footer) — issue #232. These
  // wrap the same corporate-section menu (Treasury, Foreign Exchange, Cards, …)
  // on every page, which the last-resort heading fallback would otherwise be
  // able to see and mistake for real offers.
  cleaned = cleaned.replace(/<header[^>]*>[\s\S]*?<\/header>/gi, "");
  cleaned = cleaned.replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "");
  cleaned = cleaned.replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "");

  return cleaned;
}

function parseOfferCards(
  html: string,
  pageUrl: string,
  defaultCategory: ScrapedOffer["category"],
): Partial<ScrapedOffer>[] {
  const stripped = preprocessHtml(html);

  // If the page explicitly says there are no promotions, skip all parsing
  if (/No Promotions Available/i.test(stripped)) {
    return [];
  }

  // Primary: <article class="offer-card"> (current site structure as of 2026)
  const articleOffers = parseViaOfferArticles(stripped, pageUrl, defaultCategory);
  if (articleOffers.length > 0) return articleOffers;

  // Legacy fallback: .promotion-card divs (older site layout — kept for resilience)
  const cardOffers = parseViaPromotionCards(stripped, pageUrl, defaultCategory);
  if (cardOffers.length > 0) return cardOffers;

  // Last-resort fallback: heading-based parsing (only if no card structure found)
  return parseViaHeadings(stripped, pageUrl, defaultCategory);
}

/**
 * Parse <article class="offer-card"> tiles — current People's Bank site structure.
 *
 * Structure:
 *   <article class="offer-card">
 *     <div class="discount-badge">30%</div>
 *     <div class="offer-image">
 *       <a href="...detail-page..."><img src="..." alt="..." /></a>
 *     </div>
 *     <div class="card-content">
 *       <div class="promo-short fw-medium">Merchant Name</div>
 *       <div class="meta">
 *         <span class="merchant-name">Description text</span>
 *       </div>
 *     </div>
 *   </article>
 */
function parseViaOfferArticles(
  html: string,
  pageUrl: string,
  defaultCategory: ScrapedOffer["category"],
): Partial<ScrapedOffer>[] {
  const offers: Partial<ScrapedOffer>[] = [];

  // Match each <article class="offer-card">...</article> block
  const articleRe = /<article[^>]+class="[^"]*offer-card[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
  let m: RegExpExecArray | null;

  while ((m = articleRe.exec(html)) !== null) {
    const block = m[1]!;

    // Discount badge
    const badgeMatch = block.match(/<div[^>]+class="[^"]*discount-badge[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const discountText = badgeMatch ? cleanText(badgeMatch[1]!) : "";

    // Merchant name from .promo-short
    const promoShortMatch = block.match(/<div[^>]+class="[^"]*promo-short[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const merchant = promoShortMatch ? cleanText(promoShortMatch[1]!) : "";
    if (!merchant || merchant.length < 2) continue;

    // Skip entries with non-Latin (Tamil/Sinhala) script in the merchant name
    if (NON_LATIN_SCRIPT_RE.test(merchant)) continue;

    // Description from .merchant-name span
    const descMatch = block.match(/<span[^>]+class="[^"]*merchant-name[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const rawDescription = descMatch ? stripUiChrome(htmlToStructuredText(descMatch[1]!)) : "";
    const description = rawDescription.length > 0 ? truncateDescription(rawDescription) : undefined;

    // Source URL: first <a href> inside .offer-image
    const imgLinkMatch = block.match(
      /<div[^>]+class="[^"]*offer-image[^"]*"[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"/i
    );
    const rawHref = imgLinkMatch?.[1] ?? "";
    const sourceUrl = rawHref.startsWith("http")
      ? rawHref
      : rawHref ? `${BASE_URL}${rawHref}` : pageUrl;

    // Merchant logo <img>
    const imgMatch = block.match(/<img\b[^>]+src="([^"]+)"[^>]*>/i);
    const merchantLogoUrl = imgMatch ? toAbsoluteUrl(imgMatch[1]!) : undefined;

    const allText = (description ?? "") + " " + discountText;
    const { validFrom, validUntil } = extractDates(allText);
    const discount = parseDiscount(discountText || undefined);
    const category = detectCategory(merchant, allText) ?? defaultCategory;

    const titleDiscount = discountText || extractDiscountText(allText);
    const title = (titleDiscount ? `${titleDiscount} at ${merchant}` : merchant).substring(0, 200);

    offers.push({
      bank: "peoples_bank",
      bankDisplayName: "People's Bank",
      title,
      merchant: merchant.substring(0, 100),
      description,
      ...discount,
      category,
      merchantLogoUrl,
      validFrom,
      validUntil,
      sourceUrl,
      scrapedAt: new Date(),
    });
  }

  return offers;
}

/**
 * Legacy: Parse <div class="promotion-card"> tiles (older site layout).
 * Kept as resilience fallback in case the site reverts.
 */
function parseViaPromotionCards(
  html: string,
  pageUrl: string,
  defaultCategory: ScrapedOffer["category"],
): Partial<ScrapedOffer>[] {
  const offers: Partial<ScrapedOffer>[] = [];

  const cardRe = /<div[^>]+class="[^"]*promotion-card[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?=<div|<\/)/gi;
  let m: RegExpExecArray | null;

  while ((m = cardRe.exec(html)) !== null) {
    const block = m[1]!;

    const h3Match = block.match(/<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!h3Match) continue;
    const rawHref = h3Match[1]!;
    const merchant = cleanText(h3Match[2]!);
    if (!merchant || merchant.length < 2) continue;
    if (NON_LATIN_SCRIPT_RE.test(merchant)) continue;

    const sourceUrl = rawHref.startsWith("http")
      ? rawHref
      : rawHref ? `${BASE_URL}${rawHref}` : pageUrl;

    const badgeMatch = block.match(/<span[^>]+class="[^"]*discount-badge[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const discountText = badgeMatch ? cleanText(badgeMatch[1]!) : "";

    const imgMatch = block.match(/<img\b[^>]+src="([^"]+)"[^>]*>/i);
    const merchantLogoUrl = imgMatch ? toAbsoluteUrl(imgMatch[1]!) : undefined;

    const paras = [...block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(p => stripUiChrome(htmlToStructuredText(p[1]!)))
      .filter(t => t.length > 3);

    const description = paras[0] ? truncateDescription(paras[0]) : undefined;
    const allText = paras.join(" ");
    const { validFrom, validUntil } = extractDates(allText);

    const discount = parseDiscount(discountText || extractDiscountText(merchant + " " + (description ?? "")));
    const category = detectCategory(merchant, (description ?? "") + " " + discountText) ?? defaultCategory;

    offers.push({
      bank: "peoples_bank",
      bankDisplayName: "People's Bank",
      title: (discountText ? `${discountText} at ${merchant}` : merchant).substring(0, 200),
      merchant: merchant.substring(0, 100),
      description,
      ...discount,
      category,
      merchantLogoUrl,
      validFrom,
      validUntil,
      sourceUrl,
      scrapedAt: new Date(),
    });
  }

  return offers;
}

/**
 * Last-resort fallback: scan h2–h5 headings and derive one offer per heading.
 * Only used when no card/article structure is found on the page.
 */
function parseViaHeadings(
  html: string,
  pageUrl: string,
  defaultCategory: ScrapedOffer["category"],
): Partial<ScrapedOffer>[] {
  const offers: Partial<ScrapedOffer>[] = [];
  const seen = new Set<string>();

  const headingRe = /<h[2-5][^>]*>([\s\S]*?)<\/h[2-5]>/gi;
  let m: RegExpExecArray | null;

  while ((m = headingRe.exec(html)) !== null) {
    const rawTitle = cleanText(m[1]!);
    if (!rawTitle || rawTitle.length < 5 || seen.has(rawTitle)) continue;
    // Skip Tamil/Sinhala-script headings (staff directory entries)
    if (NON_LATIN_SCRIPT_RE.test(rawTitle)) continue;
    // Skip known site-navigation/corporate-section headings (issue #232)
    if (KNOWN_NAV_HEADINGS.has(rawTitle.toLowerCase())) continue;
    seen.add(rawTitle);

    const headEnd = m.index + m[0].length;
    const before = html.slice(Math.max(0, m.index - 300), m.index);
    const after = html.slice(headEnd, headEnd + 600);

    const imgMatch =
      before.match(/<img\b[^>]+src="(https?:\/\/[^"]+)"[^>]*>/i) ??
      after.match(/<img\b[^>]+src="(https?:\/\/[^"]+)"[^>]*>/i);
    const merchantLogoUrl = imgMatch ? imgMatch[1] : undefined;

    const paras = [...after.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(p => stripUiChrome(htmlToStructuredText(p[1]!))).filter(t => t.length > 5);
    const firstPara = paras.find(t => t.toLowerCase() !== rawTitle.toLowerCase());
    // Skip the cookie-consent banner whatever its heading says (spec 102)
    if (isCookieBannerText(firstPara)) continue;
    const description = firstPara ? truncateDescription(firstPara) : undefined;
    const { validFrom, validUntil } = extractDates(paras.join(" "));

    const discountText = extractDiscountText(rawTitle + " " + (description ?? ""));
    const discount = parseDiscount(discountText);

    // Require at least one genuine offer signal (issue #232) — a real promotion
    // always carries a discount, a validity date, or a distinct description.
    // Boilerplate nav/menu headings (e.g. "Primary Dealer Unit") have none of
    // these, so skip them even if they aren't in the KNOWN_NAV_HEADINGS denylist.
    if (!discount.discountLabel && !description && !validFrom && !validUntil) continue;

    const merchant = extractMerchant(rawTitle);
    const category = detectCategory(merchant, rawTitle + " " + (description ?? "")) ?? defaultCategory;

    const linkMatch = before.match(/href="(https?:\/\/[^"]+)"/i) ?? after.match(/href="(https?:\/\/[^"]+)"/i);

    offers.push({
      bank: "peoples_bank",
      bankDisplayName: "People's Bank",
      title: rawTitle.substring(0, 200),
      merchant,
      description,
      ...discount,
      category,
      merchantLogoUrl,
      validFrom,
      validUntil,
      sourceUrl: linkMatch ? linkMatch[1]! : pageUrl,
      scrapedAt: new Date(),
    });
  }

  return offers;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function extractMerchant(title: string): string {
  const atMatch = title.match(/\bat\s+(.+?)(?:\s+with\b|\s+for\b|\s+on\b|\s+–|\s+-|,|$)/i);
  if (atMatch) return cleanText(atMatch[1]!).substring(0, 100);
  return title.substring(0, 80);
}

function extractDiscountText(text: string): string | undefined {
  const m = text.match(
    /(up\s+to\s+\d+%(?:\s+\w+)?|\d+%\s+(?:off|discount|cashback|savings?)|\d+%|buy\s+\d+\s+get\s+\d+|interest[\s-]*free|easy[\s-]?pay)/i,
  );
  return m ? m[0].trim() : undefined;
}

function extractDates(text: string): { validFrom?: Date; validUntil?: Date; condition?: string } {
  const rangeRe =
    /valid\s+from\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)(?:\s+(\d{4}))?\s+to\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)\s+(\d{4})/i;
  const rangeMatch = text.match(rangeRe);
  if (rangeMatch) {
    const [, fromDay, fromMonth, fromYear, toDay, toMonth, toYear] = rangeMatch;
    return {
      validFrom: buildDate(fromDay!, fromMonth!, fromYear ?? toYear!),
      validUntil: buildDate(toDay!, toMonth!, toYear!),
    };
  }

  const tillRe =
    /valid\s+(?:till|until|through|up\s+to)\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)\s+(\d{4})/i;
  const tillMatch = text.match(tillRe);
  if (tillMatch) {
    return { validUntil: buildDate(tillMatch[1]!, tillMatch[2]!, tillMatch[3]!) };
  }

  // Detail-page wording, e.g. "Validity: Till August 31, 2026 ((Every Monday & Wednesday))"
  const validityRe =
    /validity\s*:\s*till\s+(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:\s*\(+\s*([^)]+?)\s*\)+)?/i;
  const validityMatch = text.match(validityRe);
  if (validityMatch) {
    const [, month, day, year, condition] = validityMatch;
    return {
      validUntil: buildDate(day!, month!, year!),
      condition: condition?.trim(),
    };
  }

  return {};
}

function buildDate(day: string, month: string, year: string): Date | undefined {
  const m = MONTH_MAP[month.toLowerCase()];
  if (!m || !year) return undefined;
  const d = new Date(parseInt(year, 10), m - 1, parseInt(day, 10));
  return isNaN(d.getTime()) ? undefined : d;
}

function detectCategory(merchant: string, text: string): ScrapedOffer["category"] | null {
  const t = `${merchant} ${text}`.toLowerCase();
  if (/dining|restaurant|\bfood\b|pizza|burger|cafe|bistro/.test(t)) return "dining";
  if (/hotel|resort|accommodation|stay|lodge|leisure/.test(t)) return "travel";
  if (/travel|flight|airline|holiday/.test(t)) return "travel";
  if (/fuel|petrol|gas\s+station/.test(t)) return "fuel";
  if (/grocery|supermarket|keells|cargills|food\s+city|glomark|spar/.test(t)) return "groceries";
  if (/cinema|entertainment|movie|theme\s+park/.test(t)) return "entertainment";
  if (/wellness|spa|beauty|salon/.test(t)) return "wellness";
  if (/hospital|pharmacy|health|medical|clinic/.test(t)) return "healthcare";
  if (/online|e-commerce|digital/.test(t)) return "online";
  if (/clothing|fashion|apparel|wear/.test(t)) return "shopping";
  if (/home|furniture|appliance|electronic|hardware/.test(t)) return "homecare";
  if (/shopping|retail|boutique|jewel/.test(t)) return "shopping";
  return null;
}

function toAbsoluteUrl(raw: string): string | undefined {
  if (!raw) return undefined;
  const decoded = raw.replace(/&amp;/g, "&").trim();
  if (decoded.startsWith("http")) return decoded;
  if (decoded.startsWith("/")) return `${BASE_URL}${decoded}`;
  return undefined;
}

function cleanText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#\d+;/g, "")
    .replace(/&[a-z]+;/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Matches a trailing "See more" / "Read more" / "View more" UI-chrome fragment
 * (case-insensitive), along with any surrounding ellipsis/punctuation, anchored
 * to the end of the string. The People's Bank site embeds this toggle text as
 * plain text inside the same paragraph/span as the real offer description
 * (e.g. "...One Transaction Per Card, Per day ...See more"), so it must only
 * strip when the phrase is a trailing fragment — not when "more" appears
 * naturally mid-sentence (e.g. "and more categories").
 */
export const TRAILING_UI_CHROME_RE = /[\s.…»›]*\b(?:see|read|view)\s+more\b[\s.…»›]*$/i;

/** Strips a trailing "See more"/"Read more"/"View more" UI-chrome fragment from scraped text. */
export function stripUiChrome(text: string): string {
  return text.replace(TRAILING_UI_CHROME_RE, "").trim();
}
