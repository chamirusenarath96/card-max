/**
 * DFCC Bank scraper — unit tests
 * Spec: specs/features/091-dfcc-bank-scraper.md (AC3–AC8)
 *
 * Fixtures in __fixtures__/dfcc/ are trimmed real captures of dfcc.lk taken
 * 2026-12-18: the CMS block JSON is verbatim, only unrelated page chrome and
 * other flight rows were dropped. No test makes a network request.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../utils/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/http")>()),
  fetchHtml: vi.fn(),
  sleep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../utils/proxyProviders/registry", () => ({
  getConfiguredProviders: vi.fn(() => []),
  getBankProviderMap: vi.fn(() => ({})),
  orderedProvidersForBank: vi.fn(() => []),
}));

import {
  scrape,
  parseListingPage,
  parseDetailPage,
  buildOffer,
  discoverCategorySlugs,
  orderCategorySlugs,
  offerTitle,
  mapCategory,
  detectCategory,
  isBlockedPage,
  KNOWN_CATEGORY_SLUGS,
  LANDING_URL,
  BASE_URL,
} from "./dfcc";
import { fetchHtml } from "../utils/http";
import { getConfiguredProviders, orderedProvidersForBank } from "../utils/proxyProviders/registry";
import { ScrapedOfferSchema } from "../../specs/data/offer.schema";

const FIXTURES = path.join(__dirname, "__fixtures__", "dfcc");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

const LANDING = fixture("credit-card-offers.html");
const DINING = fixture("dining-promotion-credit.html");
const VISA = fixture("visa-offers.html");
const EPP = fixture("0-easy-payment-plans-promotion.html");
const DETAIL_TILAPIYA = fixture("detail-tilapiya-colombo.html");
const DETAIL_PULLMAN = fixture("detail-pullman-colombo-downtown.html");

/** A real-shaped page with a flight payload but no offer blocks. */
const EMPTY_FLIGHT = `<html><body><script>self.__next_f.push([1,"0:{}\\n"])</script></body></html>`;

/** Build a listing page from block objects (same flight framing as dfcc.lk). */
function listingPage(blocks: object[]): string {
  const payload = `5:{"pageDetails":{"blocks":[${blocks.map((b) => JSON.stringify(b)).join(",")}]}}\n`;
  return `<html><body><script>self.__next_f.push([1,${JSON.stringify(payload)}])</script></body></html>`;
}

function block(id: number, content: Record<string, unknown>) {
  return { id, blockable_id: 1, type: "card_offers_item", content: { category: "Credit Card", ...content }, medias: [] };
}

const NOW = new Date("2026-12-18T00:00:00Z");

/** Route fetchHtml by URL: listing fixtures, the Tilapiya detail page, 404 for other details. */
function routeFetch(overrides: Record<string, string | Error> = {}) {
  vi.mocked(fetchHtml).mockImplementation(async (url: string) => {
    if (url in overrides) {
      const v = overrides[url]!;
      if (v instanceof Error) throw v;
      return v;
    }
    if (url === LANDING_URL) return LANDING;
    if (url === `${BASE_URL}/dining-promotion-credit`) return DINING;
    if (url === `${BASE_URL}/visa-offers`) return VISA;
    if (url === `${BASE_URL}/0-easy-payment-plans-promotion`) return EPP;
    if (url === `${BASE_URL}/cards/cards-promotions/tilapiya-colombo`) return DETAIL_TILAPIYA;
    if (url.startsWith(`${BASE_URL}/cards/cards-promotions/`)) throw new Error(`HTTP 404 fetching ${url}`);
    return EMPTY_FLIGHT;
  });
}

describe("dfcc scraper", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getConfiguredProviders).mockReturnValue([]);
    vi.mocked(orderedProvidersForBank).mockReturnValue([]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  // ── AC3 ────────────────────────────────────────────────────────────────────
  it("returns one valid offer per unique fixture offer, each with DFCC bank fields (AC3)", async () => {
    routeFetch();
    const offers = await scrape();

    // dining 5 + visa 2 (1 repeats a dining offer) + EPP 1
    expect(offers).toHaveLength(7);
    for (const offer of offers) {
      expect(ScrapedOfferSchema.safeParse(offer).success).toBe(true);
      expect(offer.bank).toBe("dfcc_bank");
      expect(offer.bankDisplayName).toBe("DFCC Bank");
      expect(offer.title.length).toBeGreaterThan(0);
      expect(offer.offerType).toBeDefined();
      expect(offer.category).toBeDefined();
      expect(offer.sourceUrl).toMatch(/^https:\/\/www\.dfcc\.lk\/cards\/cards-promotions\//);
    }
  });

  it("classifies discounts with parseDiscount (AC3)", async () => {
    routeFetch();
    const offers = await scrape();
    const tilapiya = offers.find((o) => o.merchant === "Tilapiya – Colombo")!;
    expect(tilapiya).toMatchObject({ offerType: "percentage", discountPercentage: 15, discountLabel: "15% Savings" });
    expect(tilapiya.title).toBe("15% Savings on Lunch - À la carte menu at Tilapiya - Colombo");

    const epp = offers.find((o) => o.title.includes("Easy Payment Plans"))!;
    expect(epp).toMatchObject({ offerType: "installment", discountPercentage: 0, category: "installments" });
    expect(epp.discountLabel!.length).toBeLessThanOrEqual(100);

    // "for bills above Rs. 3,500/-" must not turn a 20% offer into fixed_amount
    const layards = offers.find((o) => o.merchant === "Layards Wharf by Food Studio")!;
    expect(layards).toMatchObject({ offerType: "percentage", discountPercentage: 20 });
  });

  // ── AC4 ────────────────────────────────────────────────────────────────────
  it("parses validity text into validFrom/validUntil and keeps absolute image URLs (AC4)", async () => {
    routeFetch();
    const offers = await scrape();
    const shangrila = offers.find((o) => o.merchant === "Shangri La Colombo")!;
    // "Every Thursday from 01st October 2026 to 31st May 2027"
    expect(shangrila.validFrom).toEqual(new Date("2026-10-01T00:00:00Z"));
    expect(shangrila.validUntil).toEqual(new Date("2027-05-31T00:00:00Z"));

    for (const offer of offers) {
      expect(offer.merchantLogoUrl).toMatch(/^https:\/\/properties\.dfcc\.lk\/dfccweb\/uploads\//);
    }
  });

  it("fills a date the text lacks from the detail page's CMS dates (Sri Lanka calendar day) (AC4)", async () => {
    routeFetch();
    const offers = await scrape();
    const tilapiya = offers.find((o) => o.merchant === "Tilapiya – Colombo")!;
    // listing text "Valid till 31st December 2026"; detail event_start 2026-10-20T18:30Z = 21 Oct in Colombo
    expect(tilapiya.validFrom).toEqual(new Date("2026-10-21T00:00:00Z"));
    expect(tilapiya.validUntil).toEqual(new Date("2026-12-31T00:00:00Z"));
  });

  // ── AC5 ────────────────────────────────────────────────────────────────────
  it("keeps a detail description longer than 300 chars (AC5)", async () => {
    routeFetch();
    const offers = await scrape();
    const tilapiya = offers.find((o) => o.merchant === "Tilapiya – Colombo")!;
    expect(tilapiya.description!.length).toBeGreaterThan(300);
    expect(tilapiya.description!.length).toBeLessThanOrEqual(2000);
    expect(tilapiya.description).toContain("Maximum Bill Value: Rs. 20,000/-");
    expect(tilapiya.description).toContain("Terms & Conditions");
    expect(tilapiya.description).not.toMatch(/…$/);
  });

  it("cuts a description over 2000 chars on a boundary with … (AC5)", () => {
    const [first] = parseListingPage(DINING);
    const long = Array.from({ length: 300 }, (_, i) => `Term number ${i} applies here.`).join(" ");
    const offer = buildOffer(first!, {
      listingUrl: `${BASE_URL}/dining-promotion-credit`,
      now: NOW,
      detail: { description: long },
    })!;
    expect(long.length).toBeGreaterThan(2000);
    expect(offer.description!.length).toBeLessThanOrEqual(2000);
    expect(offer.description).toMatch(/\.…$/);
  });

  it("falls back to the listing text plus offer period when the detail page fails (AC5)", async () => {
    routeFetch();
    const offers = await scrape();
    const lago = offers.find((o) => o.merchant === "Lago Italian Bistro")!;
    expect(lago.description).toMatch(/^20% Savings at Lago Italian Bistro/);
    expect(lago.description).toMatch(/\nOffer Period: /);
  });

  // ── AC6 ────────────────────────────────────────────────────────────────────
  it("skips and logs an item with no title, returning the rest (AC6)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const page = listingPage([
      block(1, { offer_name: "", discription: { en: "" }, linkpage: { en: "blank-offer" } }),
      block(2, {
        offer_name: "Good Cafe",
        discount: { en: "10%" },
        discription: { en: "10% Savings at Good Cafe. Offer valid on DFCC Credit Cards." },
        linkpage: { en: "good-cafe" },
        offercategory: "Dining",
      }),
    ]);
    routeFetch({ [`${BASE_URL}/dining-promotion-credit`]: page, [`${BASE_URL}/visa-offers`]: EMPTY_FLIGHT, [`${BASE_URL}/0-easy-payment-plans-promotion`]: EMPTY_FLIGHT });

    const offers = await scrape();
    expect(offers.map((o) => o.title)).toEqual(["10% Savings at Good Cafe"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipping invalid offer"), expect.anything());
  });

  it("ignores non-credit-card blocks", async () => {
    const page = listingPage([
      block(1, { category: "Debit Card", offer_name: "Debit Shop", discription: { en: "10% Savings at Debit Shop." }, linkpage: { en: "debit-shop" } }),
    ]);
    routeFetch({ [`${BASE_URL}/dining-promotion-credit`]: page, [`${BASE_URL}/visa-offers`]: EMPTY_FLIGHT, [`${BASE_URL}/0-easy-payment-plans-promotion`]: EMPTY_FLIGHT });
    expect(await scrape()).toEqual([]);
  });

  // ── AC7 ────────────────────────────────────────────────────────────────────
  it("retries a category through the proxy provider when the direct fetch throws (AC7)", async () => {
    const proxyFetchHtml = vi.fn().mockResolvedValue(DINING);
    const provider = { name: "brightdata-unlocker" as const, fetchHtml: proxyFetchHtml };
    vi.mocked(getConfiguredProviders).mockReturnValue([provider]);
    vi.mocked(orderedProvidersForBank).mockReturnValue([provider]);
    routeFetch({ [`${BASE_URL}/dining-promotion-credit`]: new Error("HTTP 403") });

    const offers = await scrape();
    expect(proxyFetchHtml).toHaveBeenCalledWith(`${BASE_URL}/dining-promotion-credit`, "dfcc_bank");
    expect(offers.some((o) => o.merchant === "Tilapiya – Colombo")).toBe(true);
  });

  it("treats a 200 page without a flight payload as blocked and falls through to the proxy (AC7)", async () => {
    const proxyFetchHtml = vi.fn().mockResolvedValue(DINING);
    const provider = { name: "brightdata-unlocker" as const, fetchHtml: proxyFetchHtml };
    vi.mocked(getConfiguredProviders).mockReturnValue([provider]);
    vi.mocked(orderedProvidersForBank).mockReturnValue([provider]);
    routeFetch({ [`${BASE_URL}/dining-promotion-credit`]: "<html><body>Checking your browser…</body></html>" });

    await scrape();
    expect(proxyFetchHtml).toHaveBeenCalledWith(`${BASE_URL}/dining-promotion-credit`, "dfcc_bank");
  });

  it("rejects when every category fails and no provider recovers, like other scrapers (AC7)", async () => {
    vi.mocked(fetchHtml).mockRejectedValue(new Error("ECONNRESET"));
    await expect(scrape()).rejects.toThrow(/Every category page failed/);
  });

  // ── AC8 ────────────────────────────────────────────────────────────────────
  it("fetches every category page and de-duplicates by detail URL, keeping the specific category (AC8)", async () => {
    routeFetch();
    const offers = await scrape();

    const fetched = vi.mocked(fetchHtml).mock.calls.map((c) => c[0]);
    for (const slug of KNOWN_CATEGORY_SLUGS) {
      expect(fetched).toContain(`${BASE_URL}/${slug}`);
    }
    const lago = offers.filter((o) => o.sourceUrl.endsWith("/lago-italian-bistro"));
    expect(lago).toHaveLength(1);
    expect(lago[0]!.category).toBe("dining"); // dining page is fetched before visa-offers
    expect(new Set(offers.map((o) => o.sourceUrl)).size).toBe(offers.length);
  });

  it("still scrapes the known categories when the landing page fails", async () => {
    routeFetch({ [LANDING_URL]: new Error("timeout") });
    const offers = await scrape();
    expect(offers).toHaveLength(7);
  });

  it("stops fetching detail pages after 10 consecutive failures, keeping listing-only offers", async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      block(i + 1, {
        offer_name: `Shop ${i}`,
        discount: { en: "10%" },
        discription: { en: `10% Savings at Shop ${i}. Offer valid on DFCC Credit Cards.` },
        linkpage: { en: `shop-${i}` },
        offercategory: "Clothing and Retail",
      }),
    );
    routeFetch({ [`${BASE_URL}/clothing-retail`]: listingPage(many) });

    const offers = await scrape();
    expect(offers).toHaveLength(47);
    const detailCalls = vi.mocked(fetchHtml).mock.calls.filter((c) => c[0].includes("/cards/cards-promotions/"));
    // 47 detail URLs × 2 attempts would be 94; the breaker stops well before that
    expect(detailCalls.length).toBeLessThan(40);
  });
});

describe("dfcc parsing helpers", () => {
  it("parseListingPage reads card_offers_item blocks across flight chunks and drops repeated blocks", () => {
    const blocks = parseListingPage(DINING);
    // the fixture repeats block 25387 and splits the payload across two push() chunks
    expect(blocks.map((b) => b.id)).toEqual([25387, 24982, 26063, 24949, 21574]);
    expect(blocks[0]!.content.offercategory).toBe("Dining");
  });

  it("parseListingPage returns [] for a page without blocks", () => {
    expect(parseListingPage(EMPTY_FLIGHT)).toEqual([]);
    expect(parseListingPage("<html></html>")).toEqual([]);
  });

  it("parseDetailPage resolves content_details and conditions given as $ text-row references", () => {
    const detail = parseDetailPage(DETAIL_PULLMAN)!;
    expect(detail.description).toContain("Offer 01: 20% Savings on Dinner at Pullman Colombo DownTown");
    expect(detail.description).toContain("Terms & Conditions");
    expect(detail.description).not.toMatch(/\$2[0-9a-f]/);
    expect(detail.validFrom).toEqual(new Date("2026-11-15T00:00:00Z"));
    expect(detail.validUntil).toEqual(new Date("2026-12-31T00:00:00Z"));
  });

  it("parseDetailPage returns undefined when there is no promotion_item block", () => {
    expect(parseDetailPage(EMPTY_FLIGHT)).toBeUndefined();
  });

  it("discoverCategorySlugs finds the 20 landing tiles and ignores absolute nav links", () => {
    const slugs = discoverCategorySlugs(LANDING);
    expect(slugs).toHaveLength(20);
    expect(slugs).toContain("dining-promotion-credit");
    expect(slugs).not.toContain("contact-us");
  });

  it("orderCategorySlugs puts new slugs after specific pages and before network pages", () => {
    const order = orderCategorySlugs(["dining-promotion-credit", "new-festive-offers"]);
    expect(order.indexOf("new-festive-offers")).toBeGreaterThan(order.indexOf("autocare-promotion"));
    expect(order.indexOf("new-festive-offers")).toBeLessThan(order.indexOf("visa-offers"));
    expect(new Set(order).size).toBe(order.length);
  });

  it("offerTitle drops the 'Offer valid on …' tail", () => {
    expect(offerTitle("25% Savings at Cool Kidz - Col. 04. Offer valid on DFCC Credit Cards.")).toBe(
      "25% Savings at Cool Kidz - Col. 04",
    );
    expect(offerTitle("15% Savings at Burger King with DFCC Mastercard Credit Card.")).toBe(
      "15% Savings at Burger King with DFCC Mastercard Credit Card",
    );
  });

  it("mapCategory maps DFCC categories and falls back to keywords for network pages", () => {
    expect(mapCategory("Supermarkets", "")).toBe("groceries");
    expect(mapCategory("Clothing and Retail", "")).toBe("shopping");
    expect(mapCategory("Hotels", "")).toBe("travel");
    expect(mapCategory("Opticians", "")).toBe("healthcare");
    expect(mapCategory("Visa Offers", "20% Savings on LOTTE WORLD AQUARIUM Tickets")).toBe("entertainment");
    expect(mapCategory("Visa Offers", "Fast Track to Ascott Star Rewards Platinum Tier")).toBe("travel");
    expect(mapCategory("Other", "Enjoy a Bonus Month on Annual Membership")).toBe("other");
  });

  it("detectCategory recognises healthcare before wellness", () => {
    expect(detectCategory("10% Savings on radiation therapy and health screening packages")).toBe("healthcare");
    expect(detectCategory("10% discount on all treatments & package")).toBe("wellness");
  });

  it("isBlockedPage flags pages with no flight payload", () => {
    expect(isBlockedPage("<html>Access denied</html>")).toBe(true);
    expect(isBlockedPage(DINING)).toBe(false);
  });
});
