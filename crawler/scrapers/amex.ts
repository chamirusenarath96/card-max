/**
 * American Express NTB (americanexpress.lk) offer scraper
 * Spec: specs/features/010-amex-offers.md,
 *       specs/features/102-amex-junk-offer-categories-detail-pages.md,
 *       specs/features/103-amex-regional-offers.md
 *
 * The americanexpress.lk site is server-side rendered — plain HTTP works.
 * Offers are organised by category pages under /en/offers/<category>.
 *
 * Strategy:
 *   1. Fetch each known category listing page
 *   2. Parse offer blocks: merchant (.alloffer-heading), discount (.value-limit span),
 *      validity text, and detail URL (<a> wrapping the card). Scripts are stripped
 *      first — the page's "load more" jQuery template contains an alloffer-heading.
 *   3. Fetch each unique detail page (concurrency 3) for the full offer text and
 *      special terms (spec 102); any failure keeps the listing-card description.
 *   4. Regional offers (spec 103): fetch the regional index, then each city page
 *      (same pLimit pattern), and split each page's free text into one offer per
 *      merchant (`parseRegionalPage`).
 *   5. On any error: log warning and return [] — never crash the crawl
 */
import { ScrapedOfferSchema, type ScrapedOffer } from "../../specs/data/offer.schema";
import { parseDiscount } from "../utils/parseDiscount";
import { fetchHtmlSessioned, pLimit, sleep } from "../utils/http";
import { htmlToStructuredText } from "../utils/htmlText";
import { truncateDescription } from "../utils/truncate";

const BASE_URL = "https://www.americanexpress.lk";

// Known category listing URLs — all publicly accessible via plain HTTP
const CATEGORY_URLS: Array<{ url: string; category: ScrapedOffer["category"] }> = [
  { url: `${BASE_URL}/en/offers/dining-offers`, category: "dining" },
  { url: `${BASE_URL}/en/offers/wellness-offers`, category: "wellness" },
  { url: `${BASE_URL}/en/offers/supermarket-offers`, category: "groceries" },
  { url: `${BASE_URL}/en/offers/lodging-offers`, category: "travel" },
  { url: `${BASE_URL}/en/offers/homecare-offers`, category: "homecare" },
  { url: `${BASE_URL}/en/offers/clothing-offers`, category: "shopping" },
  { url: `${BASE_URL}/en/offers/online-offers`, category: "online" },
  { url: `${BASE_URL}/en/offers/travel-offers`, category: "travel" },
  { url: `${BASE_URL}/en/offers/healthcare`, category: "healthcare" },
  { url: `${BASE_URL}/en/offers/installment-offers`, category: "installments" },
  { url: `${BASE_URL}/en/offers/special-offers`, category: "other" },
  // Spec 102 — flat category pages the scraper did not visit before
  { url: `${BASE_URL}/en/offers/jewellery-offers`, category: "shopping" },
  { url: `${BASE_URL}/en/offers/education-offers`, category: "other" },
  { url: `${BASE_URL}/en/offers/corporate-card-offers`, category: "other" },
  { url: `${BASE_URL}/en/offers/automobile`, category: "other" },
];

/** Detail pages fetched per crawl (spec 102 AC5); offers past it keep the listing description. */
export const AMEX_DETAIL_MAX_PAGES = 400;
/** Concurrent detail fetches and per-request delay (spec 083 starting values). */
export const AMEX_DETAIL_CONCURRENCY = 3;
export const AMEX_DETAIL_DELAY_MS = 800;

/** Regional index (spec 103) and the most city pages fetched per crawl. */
export const AMEX_REGIONAL_INDEX_URL = `${BASE_URL}/en/offers/regional-offers`;
export const AMEX_REGIONAL_MAX_PAGES = 100;

const MONTH_MAP: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4,
  may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4,
  jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export async function scrape(): Promise<ScrapedOffer[]> {
  console.log("[amex] Starting scrape via HTTP…");

  const allOffers: ScrapedOffer[] = [];
  const seen = new Set<string>(); // deduplicate by sourceUrl
  const cookieJar = new Map<string, string>();
  const collected: Array<{ card: OfferCard; sourceUrl: string; defaultCategory: ScrapedOffer["category"] }> = [];

  try {
    for (const { url: categoryUrl, category: defaultCategory } of CATEGORY_URLS) {
      await sleep(500);
      try {
        const html = await fetchHtmlSessioned(categoryUrl, cookieJar, BASE_URL, 0);

        if (isBlockPage(html) || isErrorPage(html)) {
          console.warn(`[amex] Category page unavailable: ${categoryUrl}`);
          continue;
        }

        const cards = parseOfferCards(html);
        console.log(`[amex] ${categoryUrl}: ${cards.length} offer cards`);

        for (const card of cards) {
          const sourceUrl = card.detailUrl || categoryUrl;
          if (seen.has(sourceUrl)) continue;
          seen.add(sourceUrl);
          collected.push({ card, sourceUrl, defaultCategory });
        }
      } catch (err) {
        console.warn(`[amex] Failed to fetch ${categoryUrl}:`, (err as Error).message);
      }
    }

    const details = await fetchDetails(
      collected.map((c) => c.card.detailUrl).filter((u) => u !== ""),
      cookieJar
    );

    for (const { card, sourceUrl, defaultCategory } of collected) {
      const detailText = card.detailUrl ? details.get(card.detailUrl) : undefined;
      const discount = parseDiscount(card.discountText || undefined);
      const dates = extractDates(card.validityText);
      const { validFrom, validUntil } =
        dates.validUntil || !detailText ? dates : extractDates(detailText);
      const category = detectCategory(card.merchant, card.discountText) ?? defaultCategory;
      const description = detailText || card.conditionsText;

      const raw: Partial<ScrapedOffer> = {
        bank: "amex_ntb",
        bankDisplayName: "American Express (NTB)",
        // Title and merchant stay the listing heading: they are the upsert key (spec 102 AC7).
        title: card.merchant.substring(0, 300),
        merchant: card.merchant.substring(0, 200),
        // AmEx category pages use generic stock photos (not merchant logos).
        // OfferImage.tsx falls back to Clearbit for proper brand logos.
        description: description ? truncateDescription(description) || undefined : undefined,
        ...discount,
        category,
        validFrom,
        validUntil,
        sourceUrl,
        scrapedAt: new Date(),
      };

      const result = ScrapedOfferSchema.safeParse(raw);
      if (result.success) {
        allOffers.push(result.data);
      } else {
        console.warn("[amex] Offer failed validation:", result.error.flatten());
      }
    }

    allOffers.push(...(await scrapeRegional(cookieJar, allOffers)));
  } catch (err) {
    console.error("[amex] Scrape failed:", err);
    return [];
  }

  console.log(`[amex] Scraped ${allOffers.length} valid offers`);
  return allOffers;
}

// ── HTML parsing helpers ─────────────────────────────────────────────────────

function isBlockPage(html: string): boolean {
  // Only check for the actual Incapsula block/incident page.
  // "_Incapsula_Resource" appears in CDN scripts on legitimate pages — do NOT check it.
  return html.includes("Incapsula incident ID");
}

function isErrorPage(html: string): boolean {
  return html.includes("General Error") || html.includes("Sorry, Something went wrong");
}

/** Removes scripts, styles, templates and comments — non-content that can mimic offer markup. */
export function stripNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
}

/** A heading that is really JS/template source, e.g. `'+entry.title+'` (spec 102 AC1). */
export function looksLikeTemplate(text: string): boolean {
  return /'\s*\+|\+\s*'|\bentry\.|\{\{|\$\{/.test(text);
}

/**
 * Fetches each unique detail page (concurrency `AMEX_DETAIL_CONCURRENCY`, capped
 * at `AMEX_DETAIL_MAX_PAGES`) and returns url → description text. Failures and
 * pages without an offer-details block are simply absent from the map, so the
 * caller keeps the listing-card description (spec 102 AC4–AC5).
 */
async function fetchDetails(urls: string[], cookieJar: Map<string, string>): Promise<Map<string, string>> {
  const unique = [...new Set(urls)];
  if (unique.length > AMEX_DETAIL_MAX_PAGES) {
    console.warn(`[amex] ${unique.length} detail pages, fetching the first ${AMEX_DETAIL_MAX_PAGES}`);
  }
  const targets = unique.slice(0, AMEX_DETAIL_MAX_PAGES);
  const out = new Map<string, string>();
  let failed = 0;
  await pLimit(
    targets.map((url) => async () => {
      try {
        const html = await fetchHtmlSessioned(url, cookieJar, BASE_URL, AMEX_DETAIL_DELAY_MS);
        const text = isBlockPage(html) || isErrorPage(html) ? "" : parseDetailPage(html);
        if (text) out.set(url, text);
        else failed++;
      } catch (err) {
        failed++;
        console.warn(`[amex] Detail page failed ${url}:`, (err as Error).message);
      }
    }),
    AMEX_DETAIL_CONCURRENCY
  );
  console.log(`[amex] detail pages: ${out.size} parsed, ${failed} kept listing text`);
  return out;
}

/** Inner HTML of the first `<div class="…offerdetail-text…">` after `from`, balancing nested divs. */
function detailBlockAfter(html: string, from: number): string {
  const start = html.slice(from).search(/<div[^>]*class="[^"]*\bofferdetail-text\b[^"]*"[^>]*>/i);
  if (start < 0) return "";
  const open = from + start;
  const bodyStart = html.indexOf(">", open) + 1;
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = bodyStart;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(html)) !== null) {
    depth += m[0][1] === "/" ? -1 : 1;
    if (depth === 0) return html.slice(bodyStart, m.index);
  }
  return html.slice(bodyStart);
}

/**
 * Offer-details text plus the special terms from a detail page; the general
 * T&Cs (boilerplate on every offer) are dropped. "" when the page has no
 * offer-details block (spec 102 AC3).
 */
export function parseDetailPage(html: string): string {
  const clean = stripNonContent(html);
  const homeAt = clean.search(/id="nav-home"/i);
  if (homeAt < 0) return "";
  const details = htmlToStructuredText(detailBlockAfter(clean, homeAt));
  if (!details) return "";

  const profileAt = clean.search(/id="nav-profile"/i);
  let special = "";
  if (profileAt >= 0) {
    const terms = detailBlockAfter(clean, profileAt);
    const general = terms.search(/General\s+Terms\s*(?:&amp;|&|and)\s*Conditions/i);
    // Cut at the start of the element holding the "General Terms" heading.
    const cut = general < 0 ? terms.length : terms.lastIndexOf("<p", general);
    special = htmlToStructuredText(terms.slice(0, cut < 0 ? general : cut));
  }
  return special ? `${details}\n\n${special}` : details;
}

type OfferCard = {
  merchant: string;
  discountText: string;
  validityText: string;
  conditionsText: string;
  detailUrl: string;
};

/**
 * Parse offer cards from a category listing page.
 * Each card is `.alloffer-box > a.alloffer-box-inner > … .alloffer-text > .alloffer-heading`.
 * Every field is read from inside the card's own anchor, so a field can never
 * come from a neighbouring card (spec 102). Scripts are stripped first: the
 * page's "load more" template contains card markup.
 */
export function parseOfferCards(rawHtml: string): OfferCard[] {
  const cards: OfferCard[] = [];
  const html = stripNonContent(rawHtml);

  const anchorRe =
    /<a\b(?=[^>]*\bclass="[^"]*\balloffer-box-inner\b)[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;

  while ((m = anchorRe.exec(html)) !== null) {
    const inner = m[1]!;
    const headingMatch = inner.match(/alloffer-heading">\s*([\s\S]*?)\s*<\/div>/i);
    if (!headingMatch) continue;
    const merchant = cleanText(headingMatch[1]!);
    if (!merchant || merchant.length < 2 || looksLikeTemplate(merchant)) continue;

    const discountMatch = inner.match(/value-limit">\s*<span>\s*([^<]+)\s*<\/span>/i);
    const discountText = discountMatch ? cleanText(discountMatch[1]!) : "";

    const validityMatch = inner.match(/Valid\s+(?:till|until|from|through)[^<]{5,60}/i);
    const validityText = validityMatch ? validityMatch[0].trim() : "";

    // Some cards link without the /en/ segment (/offers/dining-offers/kfc).
    const href = m[0].match(/\bhref="([^"]*)"/i)?.[1] ?? "";
    const detailUrl = /^https?:\/\/(?:www\.)?americanexpress\.lk\/(?:en\/)?offers\/[^"#?\s]+$/i.test(href)
      ? href
      : "";

    const conditionsText = extractConditionsText(inner, merchant, validityText);

    cards.push({ merchant, discountText, validityText, conditionsText, detailUrl });
  }

  return cards;
}

/**
 * Extracts the .alloffer-text card's full text (redemption conditions — e.g. a
 * day-of-week or date-range restriction) beyond the merchant heading and the
 * validity sentence already captured by validityText.
 *
 * Returns "" when the card has no restriction text beyond the validity sentence
 * itself (or the site's "..." placeholder), so scrape() can leave `description`
 * undefined instead of duplicating the validity clause with no added information.
 */
function extractConditionsText(cardInner: string, merchant: string, validityText: string): string {
  const at = cardInner.search(/alloffer-text">/i);
  if (at < 0) return "";

  let text = cleanText(cardInner.slice(at + "alloffer-text\">".length));
  if (text.startsWith(merchant)) {
    text = text.substring(merchant.length).trim();
  }
  if (!text) return "";

  const withoutValidity = (validityText ? text.replace(validityText, "") : text).replace(/\.{3}|…/g, "").trim();
  return withoutValidity ? text.replace(/^(?:\.{3}|…)\s*/, "") : "";
}

// ── Regional offers (spec 103) ───────────────────────────────────────────────

/** One merchant's block of a regional city page. */
export type RegionalMerchant = { merchant: string; lines: string[] };

/** Marks the start/end of a `<strong>` run so it survives `htmlToStructuredText`. */
const BOLD = "\uE010";

/**
 * Fetches the regional index and every city page (concurrency
 * `AMEX_DETAIL_CONCURRENCY`, capped at `AMEX_REGIONAL_MAX_PAGES`) and returns one
 * offer per merchant. A merchant whose name already came from `existing` (flat
 * categories) or an earlier city is skipped: the DB upserts on
 * bank + merchant + title (spec 103 AC8). Never throws (AC9).
 */
async function scrapeRegional(cookieJar: Map<string, string>, existing: ScrapedOffer[]): Promise<ScrapedOffer[]> {
  let cityUrls: string[];
  try {
    const html = await fetchHtmlSessioned(AMEX_REGIONAL_INDEX_URL, cookieJar, BASE_URL, 500);
    if (isBlockPage(html) || isErrorPage(html)) {
      console.warn("[amex] Regional index unavailable");
      return [];
    }
    cityUrls = [
      ...new Set(
        parseOfferCards(html)
          .map((c) => c.detailUrl)
          .filter((u) => /\/offers\/regional-offers\/[^/]+$/i.test(u))
      ),
    ];
  } catch (err) {
    console.warn("[amex] Failed to fetch regional index:", (err as Error).message);
    return [];
  }
  if (cityUrls.length > AMEX_REGIONAL_MAX_PAGES) {
    console.warn(`[amex] ${cityUrls.length} regional pages, fetching the first ${AMEX_REGIONAL_MAX_PAGES}`);
  }
  const targets = cityUrls.slice(0, AMEX_REGIONAL_MAX_PAGES);

  const pages = await pLimit(
    targets.map((url) => async () => {
      try {
        const html = await fetchHtmlSessioned(url, cookieJar, BASE_URL, AMEX_DETAIL_DELAY_MS);
        if (isBlockPage(html) || isErrorPage(html)) {
          console.warn(`[amex] Regional page unavailable: ${url}`);
          return { url, merchants: [] as RegionalMerchant[] };
        }
        return { url, merchants: parseRegionalPage(html) };
      } catch (err) {
        console.warn(`[amex] Regional page failed ${url}:`, (err as Error).message);
        return { url, merchants: [] as RegionalMerchant[] };
      }
    }),
    AMEX_DETAIL_CONCURRENCY
  );

  const taken = new Set(existing.map((o) => o.merchant.toLowerCase()));
  const out: ScrapedOffer[] = [];
  let skipped = 0;
  for (const { url, merchants } of pages) {
    for (const m of merchants) {
      const key = m.merchant.substring(0, 200).toLowerCase();
      if (taken.has(key)) {
        skipped++;
        console.warn(`[amex] Regional merchant "${m.merchant}" already scraped, skipping (${url})`);
        continue;
      }
      const offer = buildRegionalOffer(m, url);
      if (offer) {
        taken.add(key);
        out.push(offer);
      }
    }
  }
  console.log(`[amex] regional: ${targets.length} city pages, ${out.length} offers, ${skipped} duplicate merchants`);
  return out;
}

const OFFER_LINE_RE = /^enjoy\b|\d\s*%|^offer\s*\d/i;

function buildRegionalOffer(m: RegionalMerchant, cityUrl: string): ScrapedOffer | undefined {
  const body = m.lines.join("\n");
  const offerLine = m.lines.find((l) => OFFER_LINE_RE.test(l)) ?? m.lines[0]!;
  const { validFrom, validUntil } = extractDates(body);
  const raw: Partial<ScrapedOffer> = {
    bank: "amex_ntb",
    bankDisplayName: "American Express (NTB)",
    title: m.merchant.substring(0, 300),
    merchant: m.merchant.substring(0, 200),
    description: truncateDescription(body) || undefined,
    ...parseDiscount(offerLine),
    category: detectCategory(m.merchant, body) ?? "other",
    validFrom,
    validUntil,
    sourceUrl: `${cityUrl}#${slugify(m.merchant)}`,
    scrapedAt: new Date(),
  };
  const result = ScrapedOfferSchema.safeParse(raw);
  if (result.success) return result.data;
  console.warn("[amex] Regional offer failed validation:", result.error.flatten());
  return undefined;
}

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Splits a regional city page's `#nav-home .offerdetail-text` block into
 * merchants (spec 103). Works on text, not div structure: some pages contain
 * pasted third-party markup. Bold lines start merchants unless they are empty
 * or read like an offer ("Offer 1: 20% savings"); the page heading is skipped;
 * an un-bolded name right before an "Enjoy …" line also starts a merchant.
 */
export function parseRegionalPage(html: string): RegionalMerchant[] {
  const clean = stripNonContent(html);
  const homeAt = clean.search(/id="nav-home"/i);
  if (homeAt < 0) return [];
  const block = detailBlockAfter(clean, homeAt).replace(
    /<strong\b[^>]*>([\s\S]*?)<\/strong\s*>/gi,
    (_, inner: string) => `${BOLD}${inner}${BOLD}`
  );
  const lines = htmlToStructuredText(block)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

  const merchants: RegionalMerchant[] = [];
  let current: RegionalMerchant | undefined;
  const start = (name: string) => {
    current = { merchant: name, lines: [] };
    merchants.push(current);
  };

  lines.forEach((line, i) => {
    // Bold only when the whole line is one bold run — not "<strong>Note:</strong> text".
    const bold = line.startsWith(BOLD) && line.endsWith(BOLD);
    const text = line.replace(new RegExp(BOLD, "g"), "").replace(/\s+/g, " ").trim();
    if (!text) return;
    if (/savings\s+at\b[\s\S]*\bwith\s+your\s+Nations\s+Trust/i.test(text)) {
      current = undefined; // page heading
      return;
    }
    const next = (lines[i + 1] ?? "").replace(new RegExp(BOLD, "g"), "").trim();
    const isMerchant = bold
      ? !/%|savings|^offer\s*\d/i.test(text)
      : /^enjoy\b/i.test(next) &&
        !/^(?:enjoy|valid)\b|^•/i.test(text) &&
        text.length <= 80 &&
        (!current || current.lines.length === 0 || current.lines.some((l) => /^valid\s+(?:from|till|until)\b/i.test(l)));
    if (isMerchant) start(text);
    else current?.lines.push(text);
  });

  return merchants.filter((m) => m.lines.length > 0);
}

// ── Data extraction helpers ──────────────────────────────────────────────────

export function extractDates(text: string): { validFrom?: Date; validUntil?: Date } {
  let validFrom: Date | undefined;
  let validUntil: Date | undefined;

  // The first month/year may be omitted ("Valid from 20th to 31st December 2026"), the
  // ordinal may follow a space ("19 th") and a weekday rule may come first ("Valid on
  // Mondays from …") — regional pages, spec 103 AC7.
  const rangeRe =
    /valid\b[^\n]{0,60}?\bfrom\s+(\d{1,2})\s*(?:st|nd|rd|th)?(?:\s+(?!to\b)([a-z]+))?(?:\s+(\d{4}))?\s+to\s+(\d{1,2})\s*(?:st|nd|rd|th)?\s+([a-z]+)\s+(\d{4})/i;
  const rangeMatch = text.match(rangeRe);
  if (rangeMatch) {
    const [, fromDay, fromMonth, fromYear, toDay, toMonth, toYear] = rangeMatch;
    validFrom = buildDate(fromDay!, fromMonth ?? toMonth!, fromYear ?? toYear!);
    validUntil = buildDate(toDay!, toMonth!, toYear!);
    return { validFrom, validUntil };
  }

  const tillRe =
    /valid\s+(?:till|until|through)\s+(\d{1,2})\s*(?:st|nd|rd|th)?\s+(\w+)\s+(\d{4})/i;
  const tillMatch = text.match(tillRe);
  if (tillMatch) {
    const [, day, month, year] = tillMatch;
    validUntil = buildDate(day!, month!, year!);
    return { validFrom, validUntil };
  }

  return extractDayList(text);
}

/**
 * "Valid on 9th, 16th and 22nd December 2026" / "Valid on 16th November and 14th
 * December 2026" → first and last listed day (spec 103 AC7). Each day takes the next
 * month named after it; the year is the one closing the list. The exact days stay
 * in the description.
 */
function extractDayList(text: string): { validFrom?: Date; validUntil?: Date } {
  for (const line of text.split("\n")) {
    if (!/\bvalid\b/i.test(line)) continue;
    // "Valid on 9th, …" or "Valid on clothing on 18th, …": the list starts at a day number.
    const list = line.match(/\bon\s+(\d{1,2}(?:\d{1,2}|[a-z]+|[ ,&])*?)\s(\d{4})\b/i);
    if (!list) continue;
    const year = list[2]!;
    // Ordinal suffixes are dropped; any other word ("except", "weekends") means it is not a plain day list.
    const tokens = (list[1]!.match(/\d{1,2}|[a-z]+/gi) ?? []).filter((t) => !/^(?:st|nd|rd|th|and)$/i.test(t));
    if (tokens.some((t) => !/^\d/.test(t) && !MONTH_MAP[t.toLowerCase()])) continue;
    const dates: Date[] = [];
    let pending: string[] = [];
    for (const tok of tokens) {
      if (/^\d/.test(tok)) pending.push(tok);
      else {
        for (const day of pending) {
          const d = buildDate(day, tok, year);
          if (d) dates.push(d);
        }
        pending = [];
      }
    }
    if (dates.length === 0) continue;
    const times = dates.map((d) => d.getTime());
    return { validFrom: new Date(Math.min(...times)), validUntil: new Date(Math.max(...times)) };
  }
  return {};
}

function buildDate(day: string, month: string, year: string): Date | undefined {
  const m = MONTH_MAP[month.toLowerCase()];
  if (!m || !year) return undefined;
  const d = new Date(parseInt(year, 10), m - 1, parseInt(day, 10));
  return isNaN(d.getTime()) ? undefined : d;
}

function detectCategory(merchant: string, offerText: string): ScrapedOffer["category"] | undefined {
  const text = `${merchant} ${offerText}`.toLowerCase();
  if (/dining|restaurant|food|pizza|burger|cafe/.test(text)) return "dining";
  if (/hotel|resort|lodging|accommodation|stay/.test(text)) return "travel";
  if (/travel|flight|airline|holiday/.test(text)) return "travel";
  if (/fuel|petrol/.test(text)) return "fuel";
  if (/grocery|supermarket|keells|cargills/.test(text)) return "groceries";
  if (/cinema|entertainment|movie/.test(text)) return "entertainment";
  if (/wellness|spa|beauty|salon/.test(text)) return "wellness";
  if (/hospital|pharmacy|health|medical|clinic/.test(text)) return "healthcare";
  if (/online|e-commerce|digital/.test(text)) return "online";
  if (/clothing|fashion|apparel|wear/.test(text)) return "shopping";
  if (/home|furniture|appliance|hardware/.test(text)) return "homecare";
  if (/shopping|retail|boutique/.test(text)) return "shopping";
  return undefined;
}

function cleanText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#\d+;/g, "")
    .replace(/&#039;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
