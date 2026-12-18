/**
 * American Express NTB (americanexpress.lk) offer scraper
 * Spec: specs/features/010-amex-offers.md
 *       specs/features/101-ntb-amex-offer-detail-pages.md (full text from detail pages)
 *
 * The americanexpress.lk site is server-side rendered — plain HTTP works.
 * Offers are organised by category pages under /en/offers/<category>.
 *
 * Strategy:
 *   1. Fetch each known category listing page
 *   2. Parse offer blocks: merchant (.alloffer-heading), discount (.value-limit span),
 *      validity text, and detail URL (<a> wrapping the card)
 *   3. Fetch each card's detail page once for the full offer text (spec 101);
 *      a failed detail page falls back to the card's own text
 *   4. On any error: log warning and return [] — never crash the crawl
 */
import { ScrapedOfferSchema, type ScrapedOffer } from "../../specs/data/offer.schema";
import { parseDiscount } from "../utils/parseDiscount";
import { fetchHtmlSessioned, sleep } from "../utils/http";
import { fetchDetailPages } from "../utils/detailPages";
import { innerHtmlOfDiv } from "../utils/htmlBlock";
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
];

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
  const pending: Array<{ card: OfferCard; sourceUrl: string; defaultCategory: ScrapedOffer["category"] }> = [];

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
          pending.push({ card, sourceUrl, defaultCategory });
        }
      } catch (err) {
        console.warn(`[amex] Failed to fetch ${categoryUrl}:`, (err as Error).message);
      }
    }

    // Spec 101 AC5/AC6: the full offer text lives on each card's detail page
    // (fetched once per URL, directly — this scraper never uses a proxy).
    const details = await fetchDetailPages(
      pending.map((p) => p.card.detailUrl).filter(Boolean),
      (url) => fetchHtmlSessioned(url, cookieJar, BASE_URL, 0),
      { label: "amex", isValid: (html) => !isBlockPage(html) && !isErrorPage(html) },
    );

    for (const { card, sourceUrl, defaultCategory } of pending) {
      const discount = parseDiscount(card.discountText || undefined);
      const { validFrom, validUntil } = extractDates(card.validityText);
      const category = detectCategory(card.merchant, card.discountText) ?? defaultCategory;
      const detailHtml = card.detailUrl ? details.get(card.detailUrl) : undefined;
      const detailText = detailHtml ? extractDetailDescription(detailHtml) : "";

      const raw: Partial<ScrapedOffer> = {
        bank: "amex_ntb",
        bankDisplayName: "American Express (NTB)",
        title: card.merchant.substring(0, 300),
        merchant: card.merchant.substring(0, 200),
        // AmEx category pages use generic stock photos (not merchant logos).
        // OfferImage.tsx falls back to Clearbit for proper brand logos.
        description:
          detailText ||
          (card.conditionsText
            ? truncateDescription(card.conditionsText) // OfferSchema.description max
            : undefined),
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

type OfferCard = {
  merchant: string;
  discountText: string;
  validityText: string;
  conditionsText: string;
  detailUrl: string;
};

/**
 * Parse offer cards from a category listing page.
 * Each card follows: .alloffer-box > a.alloffer-box-inner > .alloffer-text > .alloffer-heading
 */
function parseOfferCards(html: string): OfferCard[] {
  const cards: OfferCard[] = [];

  const merchantRe = /alloffer-heading">\s*([\s\S]*?)\s*<\/div>/gi;
  let m: RegExpExecArray | null;

  while ((m = merchantRe.exec(html)) !== null) {
    const merchant = cleanText(m[1]!);
    if (!merchant || merchant.length < 2) continue;

    const blockStart = Math.max(0, m.index - 1500);
    const blockEnd = Math.min(html.length, m.index + 500);
    const block = html.substring(blockStart, blockEnd);

    const discountMatch = block.match(/value-limit">\s*<span>\s*([^<]+)\s*<\/span>/i);
    const discountText = discountMatch ? cleanText(discountMatch[1]!) : "";

    const validityMatch = block.match(/Valid\s+(?:till|until|from|through)[^<]{5,60}/i);
    const validityText = validityMatch ? validityMatch[0].trim() : "";

    const linkMatch = block.match(/href="(https?:\/\/www\.americanexpress\.lk\/en\/offers\/[^"#?]+)"/i);
    const detailUrl = linkMatch ? linkMatch[1]! : "";

    // Conditions text (redemption restrictions) can run longer than the 500-char
    // lookahead used for discount/validity/link — widen the window so an
    // unusually long conditions paragraph is still captured in full before
    // truncation happens in scrape().
    const conditionsBlockEnd = Math.min(html.length, m.index + 4000);
    const conditionsBlock = html.substring(blockStart, conditionsBlockEnd);
    const conditionsText = extractConditionsText(conditionsBlock, merchant, validityText);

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
 * itself, so scrape() can leave `description` undefined for the common case
 * instead of duplicating the validity clause with no added information.
 */
function extractConditionsText(block: string, merchant: string, validityText: string): string {
  const conditionsMatch = block.match(/alloffer-text">([\s\S]*?)<\/div>\s*<\/a>/i);
  if (!conditionsMatch) return "";

  let text = cleanText(conditionsMatch[1]!);
  if (text.startsWith(merchant)) {
    text = text.substring(merchant.length).trim();
  }
  // The listing renders a bare "..." placeholder where the offer text would go — not conditions.
  text = text.replace(/^(?:\.{3}|…)\s*/, "").trim();
  if (!text) return "";

  const withoutValidity = validityText ? text.replace(validityText, "").trim() : text;
  return withoutValidity ? text : "";
}

/**
 * Full offer text from a detail page's "OFFER DETAILS" tab
 * (`#nav-home .offerdetail-text`) — spec 101 AC5. The "TERMS & CONDITIONS"
 * tab (`#nav-profile`) is general boilerplate and deliberately ignored.
 * Returns "" when the tab or text block is missing or empty.
 */
export function extractDetailDescription(html: string): string {
  const tab = html.search(/<div\b[^>]*\bid=["']nav-home["']/i);
  if (tab < 0) return "";
  const block = innerHtmlOfDiv(html, /<div\b[^>]*class=["'][^"']*\bofferdetail-text\b[^"']*["'][^>]*>/i, tab);
  return block ? truncateDescription(htmlToStructuredText(block)) : "";
}

// ── Data extraction helpers ──────────────────────────────────────────────────

function extractDates(text: string): { validFrom?: Date; validUntil?: Date } {
  let validFrom: Date | undefined;
  let validUntil: Date | undefined;

  const rangeRe =
    /valid\s+from\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)(?:\s+(\d{4}))?\s+to\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)\s+(\d{4})/i;
  const rangeMatch = text.match(rangeRe);
  if (rangeMatch) {
    const [, fromDay, fromMonth, fromYear, toDay, toMonth, toYear] = rangeMatch;
    validFrom = buildDate(fromDay!, fromMonth!, fromYear ?? toYear!);
    validUntil = buildDate(toDay!, toMonth!, toYear!);
    return { validFrom, validUntil };
  }

  const tillRe =
    /valid\s+(?:till|until|through)\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\w+)\s+(\d{4})/i;
  const tillMatch = text.match(tillRe);
  if (tillMatch) {
    const [, day, month, year] = tillMatch;
    validUntil = buildDate(day!, month!, year!);
  }

  return { validFrom, validUntil };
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
