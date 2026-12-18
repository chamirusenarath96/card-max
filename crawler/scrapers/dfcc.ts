/**
 * DFCC Bank (dfcc.lk) credit card offer scraper
 * Spec: specs/features/091-dfcc-bank-scraper.md
 *
 * Strategy (investigation recorded in the spec's Notes):
 *  - https://www.dfcc.lk/credit-card-offers is a Next.js App Router landing
 *    page of category tiles (`<a href="dining-promotion-credit">` …). Each
 *    category page (https://www.dfcc.lk/<slug>) is server-rendered; its offer
 *    cards come from CMS blocks of `"type":"card_offers_item"` embedded in the
 *    RSC flight payload (`self.__next_f.push`). The blocks carry the offer
 *    name, discount, category, card network, description, validity text,
 *    detail-page slug and image — far cleaner than the rendered card markup,
 *    whose image `alt` text is often a file name.
 *  - Each offer has a detail page at /cards/cards-promotions/<slug> whose
 *    `promotion_item` block holds the full terms (`content_details`, plus a
 *    `conditions` text row) and ISO `event_start` / `event_end` dates.
 *  - Offers repeat across category pages (e.g. a dining offer is also on
 *    "Visa Offers"); specific categories are fetched first and offers are
 *    de-duplicated by detail URL, so the specific category wins.
 *  - Listing pages: direct fetch, proxy fallback (spec 078) when the direct
 *    fetch throws or returns a page with no flight payload (a block page).
 *    Detail pages: direct fetch only (never proxied, so no proxy cost), with
 *    bounded concurrency; a failed detail fetch keeps the listing-only offer.
 *  - A category that fails is logged and skipped; when every category fails,
 *    `scrape()` rejects so crawler/run.ts records the bank as failed.
 */
import { z } from "zod";
import { ScrapedOfferSchema, type ScrapedOffer } from "../../specs/data/offer.schema";
import { fetchHtml, pLimit, sleep } from "../utils/http";
import { fetchHtmlWithProxyFallback } from "../utils/proxyFetch";
import { parseDiscount } from "../utils/parseDiscount";
import { parseDateRange, utcDate } from "../utils/parseDateRange";
import { htmlToStructuredText, decodeEntities } from "../utils/htmlText";
import { truncateDescription } from "../utils/truncate";
import { decodeNextFlight, findJsonObjects, parseFlightTextRows, resolveFlightText } from "../utils/nextFlight";

const BANK = "dfcc_bank" as const;
const BANK_DISPLAY_NAME = "DFCC Bank";
export const BASE_URL = "https://www.dfcc.lk";
export const LANDING_URL = `${BASE_URL}/credit-card-offers`;
const DETAIL_PATH = "/cards/cards-promotions/";
const IMAGE_BASE = "https://properties.dfcc.lk/dfccweb/uploads/";

/** Category pages with a specific merchant category — fetched first. */
const SPECIFIC_SLUGS = [
  "supermarkets",
  "dining-promotion-credit",
  "online-promotion",
  "0-easy-payment-plans-promotion",
  "clothing-retail",
  "footwear",
  "hotels-credit",
  "home-appliances-promotion-2",
  "gifts-and-watches",
  "health-and-wellness",
  "kids-and-baby",
  "opticians-promotion",
  "jewellery",
  "travel-promotion",
  "autocare-promotion",
];

/** Card-network / programme pages that repeat offers from specific pages — fetched last. */
const GENERIC_SLUGS = ["visa-offers", "mastercard-offers", "pinnacle-credit", "garusaru-offers", "other-credit"];

export const KNOWN_CATEGORY_SLUGS = [...SPECIFIC_SLUGS, ...GENERIC_SLUGS];

const DETAIL_CONCURRENCY = 4;
const DETAIL_TIMEOUT_MS = 15_000;
const DETAIL_DELAY_MS = 250;
const DETAIL_RETRY_DELAY_MS = 1000;
/** Stop fetching detail pages after this many consecutive failures (e.g. blocked). */
const DETAIL_MAX_CONSECUTIVE_FAILURES = 10;
const LISTING_TIMEOUT_MS = 30_000;
/** Sri Lanka is UTC+05:30 — CMS timestamps are local midnight/end-of-day stored in UTC. */
const SRI_LANKA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// ── CMS block shapes (validated with Zod) ───────────────────────────────────

const LocalisedText = z.object({ en: z.string().nullish() }).partial().nullish();

const MediaSchema = z.object({
  uuid: z.string(),
  pivot: z.object({ crop: z.string().nullish(), role: z.string().nullish() }).partial().nullish(),
});

export const CardOfferBlockSchema = z.object({
  id: z.number(),
  type: z.literal("card_offers_item"),
  content: z.object({
    offer_name: z.string().nullish(),
    shop_category: z.string().nullish(),
    category: z.string().nullish(),
    offercategory: z.string().nullish(),
    cardType: z.string().nullish(),
    discount: LocalisedText,
    linkpage: LocalisedText,
    discription: LocalisedText,
    short_description: LocalisedText,
    start_date: z.string().nullish(),
    expire_date: z.string().nullish(),
  }),
  medias: z.array(MediaSchema).nullish(),
});

export type CardOfferBlock = z.infer<typeof CardOfferBlockSchema>;

const PromotionItemBlockSchema = z.object({
  type: z.literal("promotion_item"),
  content: z.object({
    event_title: LocalisedText,
    content_details: LocalisedText,
    conditions: z.object({ en: z.unknown() }).partial().nullish(),
    event_start: z.string().nullish(),
    event_end: z.string().nullish(),
  }),
});

const BLOCK_PREFIX = /\{"id":\d+,"blockable_id"/;

// ── Parsing ─────────────────────────────────────────────────────────────────

/**
 * Parse a category page into its `card_offers_item` blocks (deduplicated by
 * block id — the flight payload can repeat a block). Invalid blocks are dropped.
 */
export function parseListingPage(html: string): CardOfferBlock[] {
  const payload = decodeNextFlight(html);
  const seen = new Set<number>();
  const blocks: CardOfferBlock[] = [];
  for (const obj of findJsonObjects(payload, BLOCK_PREFIX)) {
    if ((obj as { type?: unknown })?.type !== "card_offers_item") continue;
    const parsed = CardOfferBlockSchema.safeParse(obj);
    if (!parsed.success) continue;
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    blocks.push(parsed.data);
  }
  return blocks;
}

export interface DfccDetail {
  /** Structured text of the offer details plus terms & conditions. */
  description?: string;
  validFrom?: Date;
  validUntil?: Date;
}

/** Parse a detail page's `promotion_item` block. `undefined` when absent. */
export function parseDetailPage(html: string): DfccDetail | undefined {
  const payload = decodeNextFlight(html);
  for (const obj of findJsonObjects(payload, BLOCK_PREFIX)) {
    if ((obj as { type?: unknown })?.type !== "promotion_item") continue;
    const parsed = PromotionItemBlockSchema.safeParse(obj);
    if (!parsed.success) continue;
    const c = parsed.data.content;
    // Long HTML is moved out of the block into a flight text row, leaving a
    // "$<id>" reference in its place — resolve both fields the same way.
    const rows = parseFlightTextRows(payload);
    const details = htmlToStructuredText(resolveFlightText(payload, c.content_details?.en, rows) ?? "");
    const conditions = htmlToStructuredText(resolveFlightText(payload, c.conditions?.en, rows) ?? "");
    const text = [details, conditions ? `Terms & Conditions\n${conditions}` : ""].filter(Boolean).join("\n\n");
    return {
      description: text || undefined,
      validFrom: cmsDate(c.event_start),
      validUntil: cmsDate(c.event_end),
    };
  }
  return undefined;
}

/**
 * Category slugs linked from the landing page's tiles — relative,
 * single-segment hrefs such as `href="dining-promotion-credit"`.
 */
export function discoverCategorySlugs(html: string): string[] {
  const slugs = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*\bhref="([a-z0-9][a-z0-9-]*)"/gi)) {
    slugs.add(m[1]!.toLowerCase());
  }
  return [...slugs];
}

/** Known specific slugs, then newly discovered slugs, then generic network pages. */
export function orderCategorySlugs(discovered: string[]): string[] {
  const known = new Set(KNOWN_CATEGORY_SLUGS);
  const extra = discovered.filter((s) => !known.has(s));
  return [...SPECIFIC_SLUGS, ...extra, ...GENERIC_SLUGS];
}

/** A CMS ISO timestamp → the Sri Lankan calendar day as UTC midnight. */
function cmsDate(iso: string | null | undefined): Date | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  const local = new Date(t + SRI_LANKA_OFFSET_MS);
  return utcDate(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
}

function clean(text: string | null | undefined): string {
  return decodeEntities(text ?? "").replace(/\s+/g, " ").trim();
}

/** "20% Savings at X. Offer valid on DFCC …" → "20% Savings at X". */
export function offerTitle(description: string): string {
  return description
    .replace(/\s*\.?\s*Offer (?:is )?valid\b[\s\S]*$/i, "")
    .replace(/[.\s]+$/, "")
    .trim();
}

const CATEGORY_MAP: Record<string, ScrapedOffer["category"]> = {
  dining: "dining",
  supermarkets: "groceries",
  online: "online",
  "clothing and retail": "shopping",
  footwear: "shopping",
  "gifts & watches": "shopping",
  jewellery: "shopping",
  "kids & baby": "shopping",
  hotels: "travel",
  travel: "travel",
  "home appliances": "homecare",
  "health & wellness": "wellness",
  "gifts & wellness": "wellness",
  opticians: "healthcare",
  "0% easy payment plans": "installments",
};

export function mapCategory(offerCategory: string | null | undefined, text: string): ScrapedOffer["category"] {
  const mapped = CATEGORY_MAP[clean(offerCategory).toLowerCase()];
  if (mapped) return mapped;
  return detectCategory(text) ?? "other";
}

/** Keyword fallback for the card-network pages ("Visa Offers", "Other", …). */
export function detectCategory(text: string): ScrapedOffer["category"] | null {
  const t = text.toLowerCase();
  if (/easy payment plan|instal{1,2}ment/.test(t)) return "installments";
  if (/dining|dine-in|restaurant|buffet|\bcaf[eé]\b|bakers?|bistro|pizza|burger|lunch|dinner|high tea|cooking/.test(t)) return "dining";
  if (/hospital|pharmacy|clinic|medical|optic|fertility|\bivf\b|cancer|therapy|health screening/.test(t)) return "healthcare";
  if (/\bspa\b|salon|wellness|beauty|fitness|\bgym\b|treatments?\b|retreat/.test(t)) return "wellness";
  if (/cinema|movie|entertainment|tickets?\b|concert|aquarium|museum|performance|theme park/.test(t)) return "entertainment";
  if (/hotel|resort|villa|\bstay\b|travel|airline|flight|holiday|\btours?\b|airport|\brides?\b|luggage|fast ?track/.test(t)) return "travel";
  if (/supermarket|grocer/.test(t)) return "groceries";
  if (/fuel|petrol/.test(t)) return "fuel";
  if (/online|www\.|\.lk\b|e-?sim/.test(t)) return "online";
  if (/furniture|appliance|electronics|hardware|tiles|solar/.test(t)) return "homecare";
  if (/fashion|clothing|apparel|footwear|jewell|watch|boutique|outlet|retail|duty free|shopping|shopper|voucher|department store|gift card|rental|wear\b/.test(t)) return "shopping";
  return null;
}

/** discountLabel is capped at 100 chars by the schema. */
function discountFields(title: string, discount: string): ReturnType<typeof parseDiscount> {
  let parsed;
  if (/easy\s*payment|instal{1,2}ment|0\s*%\s*interest/i.test(title)) {
    parsed = parseDiscount(title);
  } else if (/%/.test(discount)) {
    parsed = parseDiscount(/saving|off\b|cashback/i.test(discount) ? discount : `${discount} Savings`);
  } else {
    parsed = parseDiscount(title);
  }
  if (parsed.discountLabel && parsed.discountLabel.length > 100) {
    parsed = { ...parsed, discountLabel: truncateDescription(parsed.discountLabel, 100) };
  }
  return parsed;
}

function imageUrl(block: CardOfferBlock): string | undefined {
  const medias = block.medias ?? [];
  const media =
    medias.find((m) => m.pivot?.role === "highlight" && m.pivot?.crop === "desktop") ?? medias[0];
  if (!media?.uuid || /^data:/i.test(media.uuid)) return undefined;
  const url = /^https?:\/\//i.test(media.uuid) ? media.uuid : `${IMAGE_BASE}${media.uuid.replace(/^\/+/, "")}`;
  try {
    return new URL(encodeURI(decodeURI(url))).toString();
  } catch {
    return undefined;
  }
}

export function detailUrl(slug: string): string {
  return `${BASE_URL}${DETAIL_PATH}${encodeURIComponent(slug)}`;
}

/**
 * Build a ScrapedOffer from a listing block (and its detail page when fetched).
 * Returns `undefined` — and logs — when the result fails ScrapedOfferSchema.
 */
export function buildOffer(
  block: CardOfferBlock,
  options: { listingUrl: string; now: Date; detail?: DfccDetail },
): ScrapedOffer | undefined {
  const c = block.content;
  const name = clean(c.offer_name) || clean(c.shop_category);
  const listingText = clean(c.discription?.en);
  const title = (offerTitle(listingText) || name).substring(0, 300);
  const validityText = clean(c.short_description?.en);
  const slug = clean(c.linkpage?.en);
  const sourceUrl = slug ? detailUrl(slug) : options.listingUrl;

  const textDates = parseDateRange(validityText, { now: options.now });
  const validFrom = textDates.validFrom ?? options.detail?.validFrom ?? cmsDate(c.start_date);
  const validUntil = textDates.validUntil ?? options.detail?.validUntil ?? cmsDate(c.expire_date);

  const fallbackDescription = [listingText, validityText ? `Offer Period: ${validityText}` : ""]
    .filter(Boolean)
    .join("\n");
  const description = truncateDescription(options.detail?.description ?? fallbackDescription) || undefined;

  const raw: Partial<ScrapedOffer> = {
    bank: BANK,
    bankDisplayName: BANK_DISPLAY_NAME,
    title,
    merchant: name.substring(0, 200),
    description,
    ...discountFields(title, clean(c.discount?.en)),
    category: mapCategory(c.offercategory, `${name} ${listingText}`),
    merchantLogoUrl: imageUrl(block),
    validFrom,
    validUntil,
    sourceUrl,
    scrapedAt: options.now,
  };

  const result = ScrapedOfferSchema.safeParse(raw);
  if (!result.success) {
    console.warn(`[dfcc] Skipping invalid offer "${title || slug || block.id}":`, result.error.flatten().fieldErrors);
    return undefined;
  }
  return result.data;
}

// ── Fetching ────────────────────────────────────────────────────────────────

/** True when a 200 response is not a real DFCC page (challenge / block page). */
export function isBlockedPage(html: string): boolean {
  return !html.includes("self.__next_f.push");
}

async function fetchListing(url: string): Promise<string> {
  return fetchHtmlWithProxyFallback(url, BANK, async () => {
    const html = await fetchHtml(url, 1000, { timeoutMs: LISTING_TIMEOUT_MS });
    if (isBlockedPage(html)) throw new Error(`Block page (no flight payload) at ${url}`);
    return html;
  });
}

async function fetchDetails(urls: string[]): Promise<Map<string, DfccDetail>> {
  const details = new Map<string, DfccDetail>();
  let consecutiveFailures = 0;
  let stopped = false;
  let failed = 0;

  const tasks = urls.map((url) => async () => {
    if (stopped) return;
    try {
      // dfcc.lk intermittently answers 404/5xx for live pages — retry once.
      let html: string;
      try {
        html = await fetchHtml(url, DETAIL_DELAY_MS, { timeoutMs: DETAIL_TIMEOUT_MS });
      } catch {
        html = await fetchHtml(url, DETAIL_RETRY_DELAY_MS, { timeoutMs: DETAIL_TIMEOUT_MS });
      }
      const detail = parseDetailPage(html);
      if (!detail) throw new Error("no promotion_item block");
      details.set(url, detail);
      consecutiveFailures = 0;
    } catch (err) {
      failed++;
      consecutiveFailures++;
      console.warn(`[dfcc] Detail page failed (${url}): ${(err as Error).message}`);
      if (consecutiveFailures >= DETAIL_MAX_CONSECUTIVE_FAILURES && !stopped) {
        stopped = true;
        console.warn(
          `[dfcc] ${consecutiveFailures} consecutive detail failures — keeping listing-only offers for the rest`,
        );
      }
    }
  });

  await pLimit(tasks, DETAIL_CONCURRENCY);
  console.log(`[dfcc] Detail pages: ${details.size} parsed, ${failed} failed, ${urls.length} total`);
  return details;
}

export async function scrape(): Promise<ScrapedOffer[]> {
  console.log("[dfcc] Starting scrape…");
  const now = new Date();

  let discovered: string[] = [];
  try {
    discovered = discoverCategorySlugs(await fetchListing(LANDING_URL));
  } catch (err) {
    console.warn(`[dfcc] Landing page failed, using the known category list: ${(err as Error).message}`);
  }
  const slugs = orderCategorySlugs(discovered);

  const byUrl = new Map<string, { block: CardOfferBlock; listingUrl: string }>();
  let okCategories = 0;
  for (const slug of slugs) {
    const listingUrl = `${BASE_URL}/${slug}`;
    try {
      const blocks = parseListingPage(await fetchListing(listingUrl)).filter(
        (b) => !b.content.category || /credit/i.test(b.content.category),
      );
      okCategories++;
      let added = 0;
      for (const block of blocks) {
        const slugKey = clean(block.content.linkpage?.en);
        const key = slugKey ? detailUrl(slugKey) : `${listingUrl}#${block.id}`;
        if (byUrl.has(key)) continue;
        byUrl.set(key, { block, listingUrl });
        added++;
      }
      console.log(`[dfcc] ${slug}: ${blocks.length} offers (${added} new)`);
    } catch (err) {
      console.error(`[dfcc] Failed to scrape category "${slug}":`, (err as Error).message);
    }
    await sleep(500);
  }

  if (okCategories === 0) {
    throw new Error("[dfcc] Every category page failed");
  }

  const detailUrls = [...byUrl.keys()].filter((u) => u.startsWith(`${BASE_URL}${DETAIL_PATH}`));
  const details = await fetchDetails(detailUrls);

  const offers: ScrapedOffer[] = [];
  let skipped = 0;
  for (const [url, { block, listingUrl }] of byUrl) {
    const offer = buildOffer(block, { listingUrl, now, detail: details.get(url) });
    if (offer) offers.push(offer);
    else skipped++;
  }

  console.log(`[dfcc] Done — ${offers.length} offers (${skipped} skipped as invalid)`);
  return offers;
}
