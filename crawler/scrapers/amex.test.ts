/**
 * American Express NTB scraper — unit tests
 * Spec: specs/features/010-amex-offers.md, specs/features/041-amex-conditions-extraction.md
 *
 * Test Cases covered (per spec Test Cases table):
 *   TC1: BankSchema accepts "amex_ntb"             → unit, AC1
 *   TC2: scrape() returns array (may be empty)     → unit, AC3
 *   TC3: each offer has bank: "amex_ntb"           → unit, AC5
 *   TC4: HTTP error → returns [], no throw         → unit, AC6
 *   TC5: Error page → returns []                   → unit, AC6
 *
 * Spec 041 additions:
 *   parseOfferCards() extracts conditions text beyond the "Valid …" sentence → unit, AC1
 *   scrape() populates description when conditions text is present          → unit, AC2
 *   scrape() leaves description undefined with no extra conditions text     → unit, AC3
 *   Extracted description has HTML tags/entities stripped                   → unit, AC1
 *   description longer than 2000 chars is truncated before validation       → unit, AC4
 *   Domino's-style weekly-restriction fixture                               → unit, AC5
 *
 * Spec 102 additions (describe "spec 102"): script-template junk heading,
 * new category pages, detail-page description + fallbacks, fetch-once + cap,
 * detail-page dates, stable title/merchant. Fixtures in __fixtures__/amex/ are
 * trimmed real captures of americanexpress.lk.
 *
 * Spec 103 additions (describe "spec 103"): regional index → city pages →
 * one offer per merchant (parseRegionalPage), #slug sourceUrl, upsert-key
 * dedupe, failure isolation, extra date forms (extractDates).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("../utils/http", async () => {
  const actual = await vi.importActual<typeof import("../utils/http")>("../utils/http");
  return {
    fetchHtmlSessioned: vi.fn(),
    sleep: vi.fn().mockResolvedValue(undefined),
    pLimit: vi.fn(actual.pLimit),
  };
});

import { BankSchema } from "../../specs/data/offer.schema";
import {
  scrape,
  parseDetailPage,
  parseOfferCards,
  stripNonContent,
  looksLikeTemplate,
  AMEX_DETAIL_CONCURRENCY,
  AMEX_DETAIL_DELAY_MS,
  AMEX_DETAIL_MAX_PAGES,
  AMEX_REGIONAL_INDEX_URL,
  parseRegionalPage,
  extractDates,
  slugify,
} from "./amex";
import { fetchHtmlSessioned, pLimit } from "../utils/http";

const FIXTURES = path.join(__dirname, "__fixtures__", "amex");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

// ── Fixture HTML ─────────────────────────────────────────────────────────────

const DETAIL_URL = "https://www.americanexpress.lk/en/offers/dining-offers/pizza-hut";

/** Category listing page with one offer card — no extra redemption conditions */
const CATEGORY_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>Up to 25% Savings</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">Pizza Hut</div>
      <div class="offer-location"></div>
      <div>Valid till 31st May 2026</div>
    </div>
  </a>
</div>
</body></html>
`;

const DOMINOS_DETAIL_URL = "https://www.americanexpress.lk/en/offers/dining-offers/dominos";

/** Category listing page with a day-of-week redemption restriction (Domino's-style) */
const DOMINOS_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${DOMINOS_DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>20% Off</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">Domino's Pizza</div>
      <div class="offer-location"></div>
      <div>Valid till 31st December 2026.</div>
      <div>Applicable every Tuesday only.</div>
    </div>
  </a>
</div>
</body></html>
`;

const ENTITIES_DETAIL_URL = "https://www.americanexpress.lk/en/offers/dining-offers/kfc";

/** Category listing page whose conditions block has nested tags and HTML entities */
const ENTITIES_CONDITIONS_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${ENTITIES_DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>15% Off</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">KFC</div>
      <div class="offer-location"></div>
      <div>Valid till 30th June 2026.</div>
      <div><strong>Applicable</strong> on weekends &amp; public holidays only.</div>
    </div>
  </a>
</div>
</body></html>
`;

const LONG_DETAIL_URL = "https://www.americanexpress.lk/en/offers/dining-offers/longtext";
const LONG_CONDITIONS_TEXT = "Applicable only on selected weekdays. ".repeat(80);

/** Category listing page whose conditions block exceeds the 2000-char description limit */
const LONG_CONDITIONS_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${LONG_DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>10% Off</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">Long Text Cafe</div>
      <div class="offer-location"></div>
      <div>Valid till 1st January 2027.</div>
      <div>${LONG_CONDITIONS_TEXT}</div>
    </div>
  </a>
</div>
</body></html>
`;

const HOTEL_DETAIL_URL = "https://www.americanexpress.lk/en/offers/lodging-offers/city-hotel";

/** Merchant matching the old "lodging" keyword pattern (spec 048 — now maps to "travel") */
const HOTEL_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${HOTEL_DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>20% Off</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">City Hotel</div>
      <div class="offer-location"></div>
      <div>Enjoy a relaxing stay at our resort. Valid till 31st May 2026.</div>
    </div>
  </a>
</div>
</body></html>
`;

const FASHION_DETAIL_URL = "https://www.americanexpress.lk/en/offers/clothing-offers/fashion-trends";

/** Merchant matching the old "clothing" keyword pattern (spec 048 — now maps to "shopping") */
const FASHION_HTML = `
<html><body>
<div class="alloffer-box">
  <a href="${FASHION_DETAIL_URL}" class="alloffer-box-inner">
    <div class="alloffer-image">
      <div class="value-limit"><span>15% Off</span></div>
    </div>
    <div class="alloffer-text">
      <div class="alloffer-heading">Fashion Trends</div>
      <div class="offer-location"></div>
      <div>15% off on clothing and apparel. Valid till 31st May 2026.</div>
    </div>
  </a>
</div>
</body></html>
`;

/** Incapsula block page */
const BLOCK_HTML = `<html><body>Incapsula incident ID 99999 blocked</body></html>`;

/** AmEx error page */
const ERROR_HTML = `<html><head><title>General Error - American Express</title></head><body>
<h2>Sorry, Something went wrong. Please try again later.</h2>
</body></html>`;

/** Empty page with no offers */
const EMPTY_HTML = `<html><body><div class="main_wrapper"></div></body></html>`;

// ── Tests ────────────────────────────────────────────────────────────────────

describe("amex scraper (HTTP)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC1 — BankSchema accepts "amex_ntb"
  it('TC1: BankSchema accepts "amex_ntb"', () => {
    const result = BankSchema.safeParse("amex_ntb");
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toBe("amex_ntb");
  });

  // TC2 — scrape() returns an array (may be empty)
  it("TC2: scrape() always returns an array", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(EMPTY_HTML);

    const offers = await scrape();

    expect(Array.isArray(offers)).toBe(true);
  });

  // TC3 — returned offers have bank: "amex_ntb"
  it("TC3: each returned offer has bank: amex_ntb", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(CATEGORY_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    for (const offer of offers) {
      expect(offer.bank).toBe("amex_ntb");
      expect(offer.bankDisplayName).toBe("American Express (NTB)");
    }
  });

  // TC4 — HTTP throws → returns [], no throw
  it("TC4: HTTP error → returns [] and does not throw", async () => {
    vi.mocked(fetchHtmlSessioned).mockRejectedValue(new Error("Network connection refused"));

    const offers = await scrape();

    expect(Array.isArray(offers)).toBe(true);
    expect(offers).toHaveLength(0);
  });

  // TC4b — Incapsula block page → returns [] gracefully
  it("TC4b: Incapsula block page → scraper returns [] gracefully", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(BLOCK_HTML);

    const offers = await scrape();

    expect(offers).toHaveLength(0);
  });

  // TC5 — AmEx General Error page → returns []
  it("TC5: AmEx General Error page → returns [] without crashing", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(ERROR_HTML);

    const offers = await scrape();

    expect(offers).toHaveLength(0);
  });

  // Happy path — category page has offer cards
  it("extracts offers from category pages", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(CATEGORY_HTML);

    const offers = await scrape();

    expect(Array.isArray(offers)).toBe(true);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]).toMatchObject({
      bank: "amex_ntb",
      merchant: "Pizza Hut",
      sourceUrl: expect.stringContaining("americanexpress.lk"),
    });
  });

  // merchantLogoUrl is always undefined for AmEx — category pages use generic
  // stock photos, so OfferImage.tsx falls back to Clearbit brand logos instead.
  it("merchantLogoUrl is undefined (Clearbit handles logo resolution)", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(CATEGORY_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.merchantLogoUrl).toBeUndefined();
  });

  // Empty category page → returns []
  it("returns empty array when category pages have no offer cards", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(EMPTY_HTML);

    const offers = await scrape();

    expect(Array.isArray(offers)).toBe(true);
  });

  // Deduplication — same offer across multiple categories only appears once
  it("deduplicates offers with the same sourceUrl across category pages", async () => {
    // All category pages return the same offer card with the same detail URL
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(CATEGORY_HTML);

    const offers = await scrape();

    const urls = offers.map((o) => o.sourceUrl);
    const uniqueUrls = [...new Set(urls)];
    expect(urls.length).toBe(uniqueUrls.length);
  });

  // ── Spec 041: conditions extraction into `description` ──────────────────────

  // AC3 — no extra conditions beyond the validity sentence → description undefined
  it("leaves description undefined when there is no extra conditions text", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(CATEGORY_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.description).toBeUndefined();
  });

  // AC1, AC2, AC5 — Domino's-style day-of-week restriction is captured in description,
  // while validUntil still reflects the outer promotion end date
  it("populates description with the redemption restriction (Domino's-style weekly fixture)", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(DOMINOS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.description).toBeDefined();
    expect(offers[0]!.description).toContain("Tuesday");
    expect(offers[0]!.validUntil).toEqual(new Date(2026, 11, 31));
  });

  // AC1 — extracted description has HTML tags and entities stripped
  it("strips nested tags and decodes HTML entities in the extracted description", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(ENTITIES_CONDITIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.description).toBeDefined();
    expect(offers[0]!.description).not.toContain("<strong>");
    expect(offers[0]!.description).toContain("weekends & public holidays");
  });

  // AC4 — description longer than 2000 chars is truncated before validation,
  // so the whole offer still passes OfferInputSchema.safeParse()
  it("truncates an over-length description to 2000 chars instead of dropping the offer", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(LONG_CONDITIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.merchant).toBe("Long Text Cafe");
    expect(offers[0]!.description).toBeDefined();
    expect(offers[0]!.description!.length).toBeLessThanOrEqual(2000);
  });

  // spec 048 — "lodging" and "clothing" were merged into "travel" and "shopping"
  it("classifies hotel/resort merchants as travel, not the removed lodging category", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(HOTEL_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.merchant).toBe("City Hotel");
    expect(offers[0]!.category).toBe("travel");
  });

  it("classifies clothing/apparel merchants as shopping, not the removed clothing category", async () => {
    vi.mocked(fetchHtmlSessioned).mockResolvedValue(FASHION_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]!.merchant).toBe("Fashion Trends");
    expect(offers[0]!.category).toBe("shopping");
  });
});

// ── Spec 102 ─────────────────────────────────────────────────────────────────

const BASE = "https://www.americanexpress.lk/en/offers";
const isCategory = (url: string) => /\/en\/offers\/[a-z-]+$/.test(url);

/** A listing card; `validity` "" leaves the card without a validity line. */
const card = (slug: string, heading: string, validity = "Valid till 31st December 2026") => `
<div class="alloffer-box">
  <a href="${BASE}/dining-offers/${slug}" class="alloffer-box-inner">
    <div class="alloffer-image"><div class="value-limit"><span>20% savings</span></div></div>
    <div class="alloffer-text">
      <div class="alloffer-heading">${heading}</div>
      <div class="offer-location"></div>
      ...
      ${validity ? `<div>${validity}</div>` : ""}
    </div>
  </a>
</div>`;

/** Serves `listing` for the dining page, `empty` for other category pages, and `detail(url)` for detail pages. */
function route(listing: string, detail: (url: string) => string | Promise<string>) {
  vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) => {
    if (isCategory(url)) return url.endsWith("/dining-offers") ? listing : EMPTY_HTML;
    return detail(url);
  });
}

describe("spec 102 — junk offer, categories, detail pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("AC1: ignores the 'load more' template heading inside <script> (real special-offers capture)", async () => {
    const listing = fixture("special-offers-listing.html");
    expect(listing).toContain("'+entry.title+'");
    route(listing, () => EMPTY_HTML);

    const offers = await scrape();

    expect(offers.map((o) => o.merchant)).toEqual(["Sea-Doo Safari"]);
    expect(offers.some((o) => o.title.includes("entry."))).toBe(false);
  });

  it("AC1: rejects a template-looking heading even outside a script", async () => {
    route(card("junk", "'+entry.title+'") + card("real", "Real Cafe"), () => EMPTY_HTML);
    const offers = await scrape();
    expect(offers.map((o) => o.merchant)).toEqual(["Real Cafe"]);
  });

  it("looksLikeTemplate / stripNonContent", () => {
    expect(looksLikeTemplate("'+entry.title+'")).toBe(true);
    expect(looksLikeTemplate("{{ title }}")).toBe(true);
    expect(looksLikeTemplate("Domino's Pizza")).toBe(false);
    expect(looksLikeTemplate("Kebabs & Kurries + Bar")).toBe(false);
    expect(stripNonContent('a<script type="x">b</script><!-- c -->d<style>e</style>')).toBe("ad");
  });

  it("AC2: requests the four added category pages with their default categories", async () => {
    vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) =>
      url.endsWith("/jewellery-offers") ? card("ring", "Swarna Mahal") : EMPTY_HTML
    );

    const offers = await scrape();

    const requested = vi.mocked(fetchHtmlSessioned).mock.calls.map(([u]) => u);
    for (const slug of ["jewellery-offers", "education-offers", "corporate-card-offers", "automobile"]) {
      expect(requested).toContain(`${BASE}/${slug}`);
    }
    expect(offers).toHaveLength(1);
    expect(offers[0]!.category).toBe("shopping");
  });

  it("AC3: description = offer details + special terms, without general T&Cs (real detail capture)", async () => {
    const detail = fixture("detail-companion-dines.html");
    route(card("companion-dines-for-free-2", "Companion dines for free"), () => detail);

    const [offer] = await scrape();

    expect(offer!.description).toContain("Kebabs & Kurries - ITC Ratnadipa");
    expect(offer!.description).toContain("2 pax: 50% discount");
    expect(offer!.description).toContain("Blackout days: 24th, 25th, and 31st December 2026");
    expect(offer!.description).toContain("Special Terms & Conditions");
    expect(offer!.description).toContain("• Applicable for one transaction per Cardholder per day.");
    expect(offer!.description).not.toContain("General Terms");
    expect(offer!.description).not.toContain("fake"); // script content ignored
    expect(offer!.description!.length).toBeLessThanOrEqual(2000);
  });

  it("AC3: parseDetailPage returns '' for a page without an offer-details block", () => {
    expect(parseDetailPage(CATEGORY_HTML)).toBe("");
    expect(parseDetailPage('<div id="nav-home"><p>no block</p></div>')).toBe("");
  });

  it("AC3: keeps the details when the page has only general terms", () => {
    const html = `<div id="nav-home"><div class="col-md-6 offerdetail-text"><p>Enjoy 10% savings</p></div></div>
      <div id="nav-profile"><div class="col-md-12 offerdetail-text"><p><strong>General Terms &amp; Conditions</strong></p><ul><li>Boilerplate</li></ul></div></div>`;
    expect(parseDetailPage(html)).toBe("Enjoy 10% savings");
  });

  it("AC3: caps a long detail page at 2000 characters", async () => {
    const long = `<div id="nav-home"><div class="offerdetail-text">${"<p>Valid on selected items only.</p>".repeat(120)}</div></div>`;
    route(card("long", "Long Offer"), () => long);
    const [offer] = await scrape();
    expect(offer!.description!.length).toBeLessThanOrEqual(2000);
  });

  it.each([
    ["throws", () => Promise.reject(new Error("socket hang up"))],
    ["is blocked", () => BLOCK_HTML],
    ["shows the error page", () => ERROR_HTML],
    ["has no offer-details block", () => EMPTY_HTML],
  ])("AC4: keeps the listing description when the detail page %s", async (_label, detail) => {
    route(DOMINOS_HTML, detail as () => string | Promise<string>);
    const offers = await scrape();
    expect(offers).toHaveLength(1);
    expect(offers[0]!.description).toContain("Tuesday");
  });

  it("AC5: fetches each unique detail page once, through pLimit with the set concurrency", async () => {
    const listing = card("a", "Offer A") + card("a", "Offer A") + card("b", "Offer B");
    vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) => {
      if (isCategory(url)) return url.endsWith("/dining-offers") || url.endsWith("/lodging-offers") ? listing : EMPTY_HTML;
      return EMPTY_HTML;
    });

    await scrape();

    const detailCalls = vi.mocked(fetchHtmlSessioned).mock.calls.map(([u]) => u).filter((u) => !isCategory(u));
    expect(detailCalls.sort()).toEqual([`${BASE}/dining-offers/a`, `${BASE}/dining-offers/b`]);
    expect(vi.mocked(pLimit)).toHaveBeenCalledWith(expect.any(Array), AMEX_DETAIL_CONCURRENCY);
    expect(AMEX_DETAIL_CONCURRENCY).toBeLessThanOrEqual(3);
  });

  it("AC5: stops at AMEX_DETAIL_MAX_PAGES; later offers keep the listing text", async () => {
    const listing = Array.from({ length: AMEX_DETAIL_MAX_PAGES + 2 }, (_, i) => card(`o${i}`, `Offer ${i}`)).join("");
    route(listing, () => EMPTY_HTML);

    const offers = await scrape();

    const detailCalls = vi.mocked(fetchHtmlSessioned).mock.calls.filter(([u]) => !isCategory(u));
    expect(detailCalls).toHaveLength(AMEX_DETAIL_MAX_PAGES);
    expect(offers).toHaveLength(AMEX_DETAIL_MAX_PAGES + 2);
  });

  it("AC6: takes dates from the detail text when the listing card has none", async () => {
    const detail = `<div id="nav-home"><div class="offerdetail-text"><p>Enjoy 20% savings</p><p>Valid till 28th February 2027</p></div></div>`;
    route(card("nodate", "No Date Cafe", ""), () => detail);

    const [offer] = await scrape();

    expect(offer!.validUntil).toEqual(new Date(2027, 1, 28));
  });

  it("AC6: the listing date wins when present", async () => {
    const detail = `<div id="nav-home"><div class="offerdetail-text"><p>Valid till 28th February 2027</p></div></div>`;
    route(card("dated", "Dated Cafe"), () => detail);
    const [offer] = await scrape();
    expect(offer!.validUntil).toEqual(new Date(2026, 11, 31));
  });

  it("keeps cards whose link has no /en/ segment as separate offers (KFC-style)", async () => {
    const noEn = (slug: string, heading: string) =>
      card(slug, heading).replace(`${BASE}/dining-offers/${slug}`, `https://www.americanexpress.lk/offers/dining-offers/${slug}`);
    route(noEn("kfc", "KFC") + noEn("coffee-on-us-1", "Coffee on Us"), () => EMPTY_HTML);

    const offers = await scrape();

    expect(offers.map((o) => o.sourceUrl)).toEqual([
      "https://www.americanexpress.lk/offers/dining-offers/kfc",
      "https://www.americanexpress.lk/offers/dining-offers/coffee-on-us-1",
    ]);
  });

  it("reads every field from the card's own anchor, never a neighbour's", () => {
    const html = card("first", "First Cafe") + card("second", "Second Cafe", "").replace("20% savings", "50% savings");
    const cards = parseOfferCards(html);
    expect(cards.map((c) => [c.merchant, c.detailUrl.split("/").pop(), c.discountText, c.validityText])).toEqual([
      ["First Cafe", "first", "20% savings", "Valid till 31st December 2026"],
      ["Second Cafe", "second", "50% savings", ""],
    ]);
    // The site's "..." placeholder is not a condition.
    expect(cards[0]!.conditionsText).toBe("");
  });

  it("AC7: title and merchant stay the listing heading when a detail page is parsed", async () => {
    route(card("companion-dines-for-free-2", "Companion dines for free"), () => fixture("detail-companion-dines.html"));
    const [offer] = await scrape();
    expect(offer!.title).toBe("Companion dines for free");
    expect(offer!.merchant).toBe("Companion dines for free");
  });
});

// ── Spec 103 — regional offers ───────────────────────────────────────────────

const REGIONAL = `${BASE}/regional-offers`;
const AVISSAWELLA = `${REGIONAL}/avissawella-offers`;
const ANURADHAPURA = `${REGIONAL}/anuradhapura-offers`;
const EMBILIPITIYA = `${REGIONAL}/embilipitiya-offers`;

/** Serves the regional index + city fixtures; `overrides` replace any URL; other pages are empty. */
function routeRegional(overrides: Record<string, string | Error> = {}) {
  const pages: Record<string, string> = {
    [AMEX_REGIONAL_INDEX_URL]: fixture("regional-index.html"),
    [AVISSAWELLA]: fixture("regional-avissawella.html"),
    [ANURADHAPURA]: fixture("regional-anuradhapura.html"),
    [EMBILIPITIYA]: fixture("regional-embilipitiya.html"),
  };
  vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) => {
    const o = overrides[url];
    if (o instanceof Error) throw o;
    return o ?? pages[url] ?? EMPTY_HTML;
  });
}

describe("spec 103 — regional offers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TC1: parseRegionalPage splits the real Avissawella capture into its 4 merchants", () => {
    const merchants = parseRegionalPage(fixture("regional-avissawella.html"));
    expect(merchants.map((m) => m.merchant)).toEqual(["CAFE PLUS", "RASHMI DRESS POINT", "DIHEIN FASHION", "RAJAGIRI"]);
    expect(merchants[0]!.lines).toEqual([
      "Enjoy 10% savings with your Nations Trust Bank American Express Credit Card",
      "Valid at physical merchant outlets only",
      "Valid from 15th November to 31st December 2026",
    ]);
    // The page heading is never a merchant or a body line.
    expect(merchants.flatMap((m) => m.lines).some((l) => /Special Savings at/i.test(l))).toBe(false);
  });

  it("TC2: pasted third-party markup does not affect the split (real Anuradhapura capture)", () => {
    const html = fixture("regional-anuradhapura.html");
    expect(html).toContain("fai-CopilotMessage__content");
    const merchants = parseRegionalPage(html);
    expect(merchants.map((m) => m.merchant)).toEqual(["HOTEL RANDIYA ANURADHAPURA PVT LTD", "TN SUPER"]);
    expect(merchants[1]!.lines).toEqual([
      "Enjoy 5% savings with your Nations Trust Bank American Express Credit Card",
      "Valid for bills above LKR 10,000 at physical merchant outlets only",
      "Valid from 1st December to 31st December 2026",
    ]);
  });

  it("TC3: an un-bolded merchant before an 'Enjoy' line still starts a merchant (real Embilipitiya capture)", () => {
    const merchants = parseRegionalPage(fixture("regional-embilipitiya.html"));
    expect(merchants[0]!.merchant).toBe("CENTAURIA WILD");
    expect(merchants[0]!.lines[0]).toMatch(/^Enjoy 20% savings/);
    expect(merchants.map((m) => m.merchant)).toContain("CENTURIA HILL RESORT");
  });

  it("TC4: bold 'Offer N' lines stay in the body; empty bold runs and a bold inline label are ignored", () => {
    const html = `<div id="nav-home"><div class="offerdetail-text">
      <p><strong>Special Savings at Borella with your Nations Trust Bank American Express Credit Card</strong></p>
      <p><strong> </strong></p>
      <p><strong>SKY PORT RESTAURANT</strong></p>
      <p><strong>Offer 1: 20% savings</strong></p>
      <p>Valid on event bills above LKR 200,000</p>
      <p><strong>Offer 2: 15% savings</strong></p>
      <p><strong>Note:</strong> dine-in only</p>
      <p>Valid from 15th November to 31st December 2026</p>
    </div></div>`;
    const merchants = parseRegionalPage(html);
    expect(merchants).toEqual([
      {
        merchant: "SKY PORT RESTAURANT",
        lines: [
          "Offer 1: 20% savings",
          "Valid on event bills above LKR 200,000",
          "Offer 2: 15% savings",
          "Note: dine-in only",
          "Valid from 15th November to 31st December 2026",
        ],
      },
    ]);
    expect(parseRegionalPage("<html><body>no panes</body></html>")).toEqual([]);
  });

  it("TC5: scrape() emits one offer per merchant with the key fields and a #slug sourceUrl", async () => {
    routeRegional();

    const offers = await scrape();

    expect(offers).toHaveLength(4 + 2 + parseRegionalPage(fixture("regional-embilipitiya.html")).length);
    const cafe = offers.find((o) => o.merchant === "CAFE PLUS")!;
    expect(cafe).toMatchObject({
      bank: "amex_ntb",
      title: "CAFE PLUS",
      offerType: "percentage",
      discountPercentage: 10,
      category: "dining",
      sourceUrl: `${AVISSAWELLA}#cafe-plus`,
    });
    expect(cafe.validFrom).toEqual(new Date(2026, 10, 15));
    expect(cafe.validUntil).toEqual(new Date(2026, 11, 31));
    expect(cafe.description).toBe(
      "Enjoy 10% savings with your Nations Trust Bank American Express Credit Card\n" +
        "Valid at physical merchant outlets only\n" +
        "Valid from 15th November to 31st December 2026"
    );
    // Fashion → shopping via detectCategory; no keyword → "other".
    expect(offers.find((o) => o.merchant === "DIHEIN FASHION")!.category).toBe("shopping");
    expect(offers.find((o) => o.merchant === "RAJAGIRI")!.category).toBe("other");
    expect(offers.find((o) => o.merchant === "HOTEL RANDIYA ANURADHAPURA PVT LTD")!.category).toBe("travel");
    expect(new Set(offers.map((o) => o.sourceUrl)).size).toBe(offers.length);
    expect(slugify("CHAMATHKA - (DE ANGELO PVT LTD)")).toBe("chamathka-de-angelo-pvt-ltd");
  });

  it("TC6: city pages go through pLimit (concurrency 3, 800 ms); only regional tiles are fetched", async () => {
    routeRegional();

    await scrape();

    const calls = vi.mocked(fetchHtmlSessioned).mock.calls;
    const cityCalls = calls.filter(([u]) => u.startsWith(`${REGIONAL}/`));
    expect(cityCalls.map(([u]) => u).sort()).toEqual([ANURADHAPURA, AVISSAWELLA, EMBILIPITIYA]);
    for (const c of cityCalls) expect(c[3]).toBe(AMEX_DETAIL_DELAY_MS);
    // The tiles' calendar links (/offers/calendar/…) are never fetched.
    expect(calls.some(([u]) => u.includes("/calendar/"))).toBe(false);
    expect(vi.mocked(pLimit)).toHaveBeenCalledWith(expect.any(Array), AMEX_DETAIL_CONCURRENCY);
    expect(AMEX_DETAIL_CONCURRENCY).toBe(3);
    expect(AMEX_DETAIL_DELAY_MS).toBe(800);
  });

  it("TC7: a regional merchant already scraped from a flat category is skipped", async () => {
    routeRegional({ [`${BASE}/dining-offers`]: card("cafe-plus", "Cafe Plus") });

    const offers = await scrape();

    const cafes = offers.filter((o) => o.merchant.toLowerCase() === "cafe plus");
    expect(cafes).toHaveLength(1);
    expect(cafes[0]!.sourceUrl).toBe(`${BASE}/dining-offers/cafe-plus`);
    expect(offers.some((o) => o.merchant === "RASHMI DRESS POINT")).toBe(true);
  });

  it("TC8: a failing city page or error index never drops flat-category offers", async () => {
    routeRegional({
      [`${BASE}/dining-offers`]: card("real", "Real Cafe"),
      [AVISSAWELLA]: new Error("ECONNRESET"),
      [ANURADHAPURA]: ERROR_HTML,
    });
    const offers = await scrape();
    expect(offers.map((o) => o.merchant)).toContain("Real Cafe");
    expect(offers.some((o) => o.sourceUrl.startsWith(AVISSAWELLA))).toBe(false);
    expect(offers.some((o) => o.sourceUrl.startsWith(ANURADHAPURA))).toBe(false);
    expect(offers.some((o) => o.sourceUrl.startsWith(EMBILIPITIYA))).toBe(true);

    vi.clearAllMocks();
    routeRegional({ [`${BASE}/dining-offers`]: card("real", "Real Cafe"), [AMEX_REGIONAL_INDEX_URL]: new Error("timeout") });
    expect((await scrape()).map((o) => o.merchant)).toEqual(["Real Cafe"]);

    vi.clearAllMocks();
    routeRegional({ [`${BASE}/dining-offers`]: card("real", "Real Cafe"), [AMEX_REGIONAL_INDEX_URL]: BLOCK_HTML });
    expect((await scrape()).map((o) => o.merchant)).toEqual(["Real Cafe"]);
  });

  it("TC9: extractDates handles the regional date forms", () => {
    expect(extractDates("Valid from 20th to 31st December 2026")).toEqual({
      validFrom: new Date(2026, 11, 20),
      validUntil: new Date(2026, 11, 31),
    });
    expect(extractDates("Valid from 19 th to 21 st December 2026")).toEqual({
      validFrom: new Date(2026, 11, 19),
      validUntil: new Date(2026, 11, 21),
    });
    expect(extractDates("Valid from 1st December 2026 to 5th January 2027")).toEqual({
      validFrom: new Date(2026, 11, 1),
      validUntil: new Date(2027, 0, 5),
    });
    expect(extractDates("Valid on Mondays and Wednesdays from 16th November to 30th December 2026")).toEqual({
      validFrom: new Date(2026, 10, 16),
      validUntil: new Date(2026, 11, 30),
    });
    expect(extractDates("Valid for bills above LKR 6,000\nValid on 15th and 16th December 2026")).toEqual({
      validFrom: new Date(2026, 11, 15),
      validUntil: new Date(2026, 11, 16),
    });
    expect(extractDates("Valid on clothing on 16th November and 14th December 2026")).toEqual({
      validFrom: new Date(2026, 10, 16),
      validUntil: new Date(2026, 11, 14),
    });
    expect(extractDates("Valid on all days except 25 December 2026")).toEqual({});
    // Unchanged forms
    expect(extractDates("Valid till 31st May 2026")).toEqual({ validFrom: undefined, validUntil: new Date(2026, 4, 31) });
  });
});
