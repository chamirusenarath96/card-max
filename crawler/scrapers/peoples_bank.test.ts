/**
 * People's Bank scraper — unit tests
 * Spec: specs/features/011-new-banks.md, specs/features/096-peoples-bank-fetch-timeouts.md,
 *       specs/features/102-peoples-bank-waf-block-and-junk.md
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../utils/http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/http")>();
  return { ...actual, fetchHtml: vi.fn(), sleep: vi.fn() };
});

vi.mock("../utils/proxyFetch", () => ({ fetchHtmlWithProxyFallback: vi.fn() }));

import {
  scrape,
  stripUiChrome,
  isRetryableError,
  describeError,
  DEFAULT_LIMITS,
  isWafBlockPage,
  isCookieBannerText,
  WafBlockedError,
  KNOWN_NAV_HEADINGS,
} from "./peoples_bank";
import { fetchHtml, FetchTimeoutError } from "../utils/http";
import { fetchHtmlWithProxyFallback } from "../utils/proxyFetch";

/**
 * Route fetchHtml by URL substring (spec 096): listings are now all fetched
 * before any detail page, so call-order mocks no longer line up with pages.
 * Unmatched URLs get the "No Promotions Available" page.
 */
function mockPages(pages: Record<string, string | Error>): void {
  vi.mocked(fetchHtml).mockImplementation(async (url: string) => {
    const hit = Object.entries(pages).find(([fragment]) => url.includes(fragment));
    if (!hit) return NO_PROMOTIONS_HTML;
    if (hit[1] instanceof Error) throw hit[1];
    return hit[1];
  });
}

// ── HTML fixtures ────────────────────────────────────────────────────────────

/** Current People's Bank site structure (2026): <article class="offer-card"> */
const OFFER_CARD_HTML = `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">30%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/"
         onclick="window.open(this.href, '_blank'); return false;"
         style="display: block; width: 100%; height: 100%;">
        <img src="https://www.peoplesbank.lk/roastoth/2023/03/keels.jpg"
             alt="Keells – 30% off – Credit" />
      </a>
    </div>
    <div class="card-content">
      <div>
        <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/"
           style="text-decoration: none; color: inherit;">
          <div class="promo-short fw-medium">Keells</div>
        </a>
        <div class="meta">
          <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/"
             style="text-decoration: none; color: inherit;">
            <span class="merchant-name">
              30% off on Fresh Vegetables, Fruit, Seafood &amp; Fresh Meat
              Minimum Bill Value - Rs.4,000/-
              Maximum Discount - Rs.1,000/-
            </span>
          </a>
        </div>
      </div>
    </div>
  </article>
  <article class="offer-card" role="article">
    <div class="discount-badge">25%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/glomark-25/">
        <img src="https://www.peoplesbank.lk/roastoth/glomark.jpg" alt="Glomark" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Softlogic Glomark</div>
      <div class="meta">
        <span class="merchant-name">25% off on fresh produce. Min bill Rs.2,500/-</span>
      </div>
    </div>
  </article>
</section>
</body></html>
`;

/** Page with "No Promotions Available" message — should produce zero offers */
const NO_PROMOTIONS_HTML = `
<!DOCTYPE html><html><body>
<section>
  <h2>No Promotions Available</h2>
  <p>There are currently no active promotions in this category.</p>
</section>
</body></html>
`;

/** Merchants matching the old "lodging"/"clothing" keyword patterns (spec 048) */
const CONSOLIDATED_CATEGORY_HTML = `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">20%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/city-hotel-20-off/">
        <img src="https://www.peoplesbank.lk/roastoth/hotel.jpg" alt="City Hotel" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">City Hotel</div>
      <div class="meta">
        <span class="merchant-name">Enjoy a relaxing stay at our resort</span>
      </div>
    </div>
  </article>
  <article class="offer-card" role="article">
    <div class="discount-badge">15%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/fashion-trends-15-off/">
        <img src="https://www.peoplesbank.lk/roastoth/fashion.jpg" alt="Fashion Trends" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Fashion Trends</div>
      <div class="meta">
        <span class="merchant-name">15% off on clothing and apparel</span>
      </div>
    </div>
  </article>
</section>
</body></html>
`;

/**
 * Page with staff-directory popup modals (sgpb-main-popup-data-container).
 * The popup divs contain Tamil-script manager names in <h2> elements.
 * These must be stripped before parsing — not returned as merchant names.
 */
const STAFF_POPUP_HTML = `
<!DOCTYPE html><html><body>
<main><p>No credit card promotions in this category.</p></main>
<div class="sgpb-main-popup-data-container-9395" style="position:fixed;opacity:0;filter:opacity(0%);">
  <h1>உதவிப் பொது முகாமையாளர் - கிளை முகாமைத்துவம்</h1>
  <h2 style="font-family: sansation-Bold;">திரு.சுஜீவ ராஜபக்</h2>
  <h7>Tel: 0112055840 Email: shantha@peoplesbank.lk</h7>
</div>
<div class="sgpb-main-popup-data-container-9244" style="position:fixed;opacity:0;filter:opacity(0%);">
  <h2 style="font-family: sansation-Bold;">திரு. குமார் குணவர்தன</h2>
  <h7>Tel: 0112481388 Email: ravikaran@peoplesbank.lk</h7>
</div>
</body></html>
`;

/** Legacy .promotion-card structure — exercises the legacy fallback path */
const LEGACY_CARD_HTML = `
<!DOCTYPE html><html><body>
<div class="promotion-card">
  <span class="discount-badge">15% off</span>
  <img src="https://www.peoplesbank.lk/images/pizza-hut.jpg" alt="Pizza Hut">
  <h3><a href="/pizza-hut-offer">Pizza Hut</a></h3>
  <p>Enjoy 15% discount on dine-in and takeaway orders.</p>
  <p>Valid till 31 December 2026</p>
</div>
</body></html>
`;

/** Heading-based layout (last-resort fallback) */
const HEADING_HTML = `
<!DOCTYPE html><html><body>
  <main>
    <h3>Buy 1 Get 1 Free at Barista Coffee</h3>
    <p>Complimentary coffee for People's Bank cardholders. Valid till 31 March 2026.</p>
  </main>
</body></html>
`;

/**
 * Page with no real offer-card/promotion-card markup, so parsing falls through
 * to the last-resort heading scan — and the only headings present are the
 * site's own corporate-section navigation menu (issue #232). These must NOT
 * be ingested as fake offers.
 */
const NAV_ONLY_HEADING_HTML = `
<!DOCTYPE html><html><body>
  <header>
    <nav>
      <h3>Personal Digital Banking</h3>
      <h3>Merchant & Payments</h3>
      <h4>Cards</h4>
    </nav>
  </header>
  <main>
    <h3>Treasury Information</h3>
    <h3>Primary Dealer Unit</h3>
    <h4>Investment Banking Unit</h4>
    <h4>Foreign Exchange</h4>
    <h4>Foreign Currency</h4>
    <h3>Overseas Customer Services</h3>
    <h3>Support & Security</h3>
    <h3>Digital Wallet</h3>
    <h4>Business Digital Banking</h4>
  </main>
  <footer>
    <h4>About Us</h4>
  </footer>
</body></html>
`;

/**
 * A genuine offer heading mixed in alongside nav-menu headings, to confirm the
 * fallback still surfaces the real offer while dropping the boilerplate ones.
 */
const NAV_PLUS_REAL_OFFER_HEADING_HTML = `
<!DOCTYPE html><html><body>
  <header><h3>Treasury Information</h3></header>
  <main>
    <h3>Buy 1 Get 1 Free at Barista Coffee</h3>
    <p>Complimentary coffee for People's Bank cardholders. Valid till 31 March 2026.</p>
    <h3>Foreign Exchange</h3>
  </main>
</body></html>
`;

/**
 * Current offer-card structure with a trailing "...See more" UI-chrome fragment
 * baked into the .merchant-name span text, matching the live peoplesbank.lk markup
 * (spec 050 / issue #90).
 */
const OFFER_CARD_SEE_MORE_HTML = `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">30%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/">
        <img src="https://www.peoplesbank.lk/roastoth/2023/03/keels.jpg" alt="Keells" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Keells</div>
      <div class="meta">
        <span class="merchant-name">
          30% off on Fresh Vegetables, Fruit, Seafood &amp; Fresh Meat
          One Transaction Per Card, Per day <span style="color: red; font-weight: 700;">...See more</span>
        </span>
      </div>
    </div>
  </article>
</section>
</body></html>
`;

/** Legacy .promotion-card structure with a trailing "Read more" fragment (AC1, AC3) */
const LEGACY_CARD_READ_MORE_HTML = `
<!DOCTYPE html><html><body>
<div class="promotion-card">
  <span class="discount-badge">15% off</span>
  <img src="https://www.peoplesbank.lk/images/pizza-hut.jpg" alt="Pizza Hut">
  <h3><a href="/pizza-hut-offer">Pizza Hut</a></h3>
  <p>Enjoy 15% discount on dine-in and takeaway orders. Read more</p>
  <p>Valid till 31 December 2026</p>
</div>
</body></html>
`;

/** Heading-based layout with a trailing "View more" fragment (AC2, AC3) */
const HEADING_VIEW_MORE_HTML = `
<!DOCTYPE html><html><body>
  <main>
    <h3>Buy 1 Get 1 Free at Barista Coffee</h3>
    <p>Complimentary coffee for People's Bank cardholders. View more</p>
  </main>
</body></html>
`;

/**
 * Single offer-card article whose listing-page text has no recognizable
 * validity wording, so the listing pass yields no validUntil (spec 054).
 */
const SINGLE_OFFER_CARD_NO_DATE_HTML = `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">30%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/">
        <img src="https://www.peoplesbank.lk/roastoth/2023/03/keels.jpg" alt="Keells" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Keells</div>
      <div class="meta">
        <span class="merchant-name">30% off on Fresh Vegetables, Fruit, Seafood</span>
      </div>
    </div>
  </article>
</section>
</body></html>
`;

/**
 * Same as above, but the listing pass already yields a validUntil, so the
 * detail-page fetch should be skipped entirely (AC4).
 */
const SINGLE_OFFER_CARD_WITH_DATE_HTML = `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">30%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/keells-30-off-credit/">
        <img src="https://www.peoplesbank.lk/roastoth/2023/03/keels.jpg" alt="Keells" />
      </a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Keells</div>
      <div class="meta">
        <span class="merchant-name">30% off on Fresh Vegetables. Valid till 31 December 2026</span>
      </div>
    </div>
  </article>
</section>
</body></html>
`;

/** Detail page containing the `Validity: Till <date> ((<condition>))` wording (AC2, AC3) */
const DETAIL_PAGE_VALIDITY_HTML = `
<!DOCTYPE html><html><body>
<main>
  <h1>Keells — 30% off</h1>
  <p>30% off on Fresh Vegetables, Fruit, Seafood &amp; Fresh Meat.</p>
  <p>Validity: Till August 31, 2026 ((Every Monday &amp; Wednesday))</p>
</main>
</body></html>
`;

/** Detail page with the validity line but no parenthesised condition (edge case) */
const DETAIL_PAGE_VALIDITY_NO_CONDITION_HTML = `
<!DOCTYPE html><html><body>
<main><p>Validity: Till August 31, 2026</p></main>
</body></html>
`;

/** Detail page with no recognizable validity line at all (AC5) */
const DETAIL_PAGE_NO_VALIDITY_HTML = `
<!DOCTYPE html><html><body>
<main><p>Terms and conditions apply. Contact your nearest branch for details.</p></main>
</body></html>
`;

// ── Tests ────────────────────────────────────────────────────────────────────

describe("peoples_bank scraper", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns offers with bank=peoples_bank and correct bankDisplayName", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    offers.forEach((o) => {
      expect(o.bank).toBe("peoples_bank");
      expect(o.bankDisplayName).toBe("People's Bank");
    });
  });

  it("parses merchant name from .promo-short and builds descriptive title", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells).toBeDefined();
    expect(keells!.title).toContain("30%");
    expect(keells!.title).toContain("Keells");
  });

  it("extracts discount badge and classifies offer type correctly", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells?.offerType).toBe("percentage");
    expect(keells?.discountPercentage).toBe(30);
  });

  it("extracts merchant logo URL and source URL from offer-image link", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells?.merchantLogoUrl).toContain("keels.jpg");
    expect(keells?.sourceUrl).toContain("peoplesbank.lk/promotion/");
  });

  it("extracts description from .merchant-name span", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells?.description).toBeDefined();
    expect(keells?.description).toContain("Vegetables");
  });

  it("parses multiple offer-card articles from a single page", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const merchants = offers.map((o) => o.merchant);
    expect(merchants).toContain("Keells");
    expect(merchants).toContain("Softlogic Glomark");
  });

  it("returns 0 offers when page shows 'No Promotions Available'", async () => {
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    expect(offers).toHaveLength(0);
  });

  it("strips staff popup modals and does not produce Tamil-script merchant names", async () => {
    vi.mocked(fetchHtml).mockResolvedValue(STAFF_POPUP_HTML);

    const offers = await scrape();

    // No Tamil/Sinhala-script names should appear as merchant names
    for (const offer of offers) {
      expect(/[஀-௿඀-෿]/.test(offer.merchant)).toBe(false);
    }
    // The page has no actual offers
    expect(offers).toHaveLength(0);
  });

  it("falls back to legacy .promotion-card parsing when no article cards found", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(LEGACY_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers.find((o) => o.merchant === "Pizza Hut")).toBeDefined();
  });

  it("falls back to heading-based parsing as last resort", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(HEADING_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]?.bank).toBe("peoples_bank");
  });

  // issue #232 — site-navigation headings were being ingested as fake offers
  describe("filters out site-navigation headings in the heading fallback (issue #232)", () => {
    it("returns zero offers when the page has only nav/menu headings, no real offers", async () => {
      vi.mocked(fetchHtml).mockResolvedValue(NAV_ONLY_HEADING_HTML);

      const offers = await scrape();

      expect(offers).toHaveLength(0);
    });

    it("does not produce offers for any known nav-section name", async () => {
      vi.mocked(fetchHtml).mockResolvedValue(NAV_ONLY_HEADING_HTML);

      const offers = await scrape();

      const junkNames = [
        "treasury information",
        "primary dealer unit",
        "investment banking unit",
        "foreign exchange",
        "foreign currency",
        "overseas customer services",
        "support & security",
        "digital wallet",
        "business digital banking",
        "personal digital banking",
        "merchant & payments",
        "cards",
        "about us",
      ];
      for (const offer of offers) {
        expect(junkNames).not.toContain(offer.merchant.toLowerCase());
        expect(junkNames).not.toContain(offer.title.toLowerCase());
      }
    });

    it("still surfaces a real offer when nav headings appear on the same page", async () => {
      vi.mocked(fetchHtml).mockResolvedValueOnce(NAV_PLUS_REAL_OFFER_HEADING_HTML);
      vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

      const offers = await scrape();

      expect(offers.length).toBe(1);
      expect(offers[0]?.title).toContain("Barista Coffee");
    });

    it("drops a heading with no discount, description, or validity signal even if not in the denylist", async () => {
      vi.mocked(fetchHtml).mockResolvedValue(`
        <!DOCTYPE html><html><body>
          <main><h3>Some Unlisted Corporate Section</h3></main>
        </body></html>
      `);

      const offers = await scrape();

      expect(offers).toHaveLength(0);
    });
  });

  it("deduplicates same offer seen across multiple category pages", async () => {
    // Same offer-card HTML returned for two categories
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keellsOffers = offers.filter((o) => o.merchant === "Keells");
    expect(keellsOffers.length).toBe(1);
  });

  it("handles HTTP errors per category gracefully and continues", async () => {
    vi.mocked(fetchHtml).mockRejectedValueOnce(new Error("HTTP 503"));
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    // Gets offers from second category despite first failing
    expect(offers.length).toBeGreaterThan(0);
  });

  it("detects groceries category for supermarket merchants", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells?.category).toBe("groceries");
  });

  // spec 048 — "lodging" and "clothing" were merged into "travel" and "shopping"
  it("classifies hotel/resort merchants as travel, not the removed lodging category", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(CONSOLIDATED_CATEGORY_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const hotel = offers.find((o) => o.merchant === "City Hotel");
    expect(hotel?.category).toBe("travel");
  });

  it("classifies clothing/apparel merchants as shopping, not the removed clothing category", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(CONSOLIDATED_CATEGORY_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const fashion = offers.find((o) => o.merchant === "Fashion Trends");
    expect(fashion?.category).toBe("shopping");
  });

  // spec 050 / issue #90 — strip "See more"/"Read more"/"View more" UI-chrome
  describe("stripUiChrome (spec 050 / issue #90)", () => {
    it("strips a trailing '...See more' fragment", () => {
      expect(stripUiChrome("Per day ...See more")).toBe("Per day");
    });

    it("strips 'Read more' and 'View more' trailing fragments the same way (AC3)", () => {
      expect(stripUiChrome("Enjoy 15% discount on dine-in. Read more")).toBe(
        "Enjoy 15% discount on dine-in",
      );
      expect(stripUiChrome("Complimentary coffee for cardholders. View more")).toBe(
        "Complimentary coffee for cardholders",
      );
    });

    it("is case-insensitive and tolerates trailing punctuation/symbols", () => {
      expect(stripUiChrome("Some offer text See More")).toBe("Some offer text");
      expect(stripUiChrome("Some offer text See more...")).toBe("Some offer text");
      expect(stripUiChrome("Some offer text see more »")).toBe("Some offer text");
    });

    it("does not strip 'more' when it's part of normal description text (AC4)", () => {
      expect(stripUiChrome("Enjoy this offer and more categories")).toBe(
        "Enjoy this offer and more categories",
      );
      expect(stripUiChrome("Up to 45% off and more")).toBe("Up to 45% off and more");
    });

    it("returns an empty string when the entire input is a chrome fragment", () => {
      expect(stripUiChrome("...See more")).toBe("");
    });

    it("is a no-op on text with no chrome fragment", () => {
      expect(stripUiChrome("Complimentary dessert with any main course")).toBe(
        "Complimentary dessert with any main course",
      );
    });
  });

  it("strips trailing '...See more' from .merchant-name description in parseViaOfferArticles (issue #90)", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(OFFER_CARD_SEE_MORE_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const keells = offers.find((o) => o.merchant === "Keells");
    expect(keells?.description).toBeDefined();
    expect(keells!.description!.toLowerCase()).not.toContain("see more");
    expect(keells!.description).toContain("Per day");
  });

  it("strips trailing 'Read more' from description in parseViaPromotionCards (AC1)", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(LEGACY_CARD_READ_MORE_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    const pizzaHut = offers.find((o) => o.merchant === "Pizza Hut");
    expect(pizzaHut?.description).toBeDefined();
    expect(pizzaHut!.description!.toLowerCase()).not.toContain("read more");
    expect(pizzaHut!.description).toContain("takeaway orders");
  });

  it("strips trailing 'View more' from description in parseViaHeadings fallback (AC2)", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(HEADING_VIEW_MORE_HTML);
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();

    expect(offers.length).toBeGreaterThan(0);
    const description = offers[0]?.description;
    expect(description).toBeDefined();
    expect(description!.toLowerCase()).not.toContain("view more");
    expect(description).toContain("Complimentary coffee");
  });

  // spec 054 / issue #96 — detail-page validity date extraction
  describe("detail-page validity fetch (spec 054 / issue #96)", () => {
    it("fetches detail page and extracts validUntil when listing pass has no date (AC1, AC2)", async () => {
      mockPages({
        "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML,
        "promotion/keells-30-off-credit/": DETAIL_PAGE_VALIDITY_HTML,
      });

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells).toBeDefined();
      expect(keells?.validUntil).toBeInstanceOf(Date);
      expect(keells!.validUntil!.getFullYear()).toBe(2026);
      expect(keells!.validUntil!.getMonth()).toBe(7); // August = 7
      expect(keells!.validUntil!.getDate()).toBe(31);

      // Detail page was fetched using the offer's sourceUrl
      expect(vi.mocked(fetchHtml).mock.calls.map((c) => c[0])).toContain(
        "https://www.peoplesbank.lk/promotion/keells-30-off-credit/",
      );
    });

    it("appends parenthesised condition text to description (AC3)", async () => {
      mockPages({
        "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML,
        "promotion/keells-30-off-credit/": DETAIL_PAGE_VALIDITY_HTML,
      });

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells?.description).toContain("Every Monday & Wednesday");
    });

    it("leaves description unchanged when the validity line has no condition (edge case)", async () => {
      mockPages({
        "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML,
        "promotion/keells-30-off-credit/": DETAIL_PAGE_VALIDITY_NO_CONDITION_HTML,
      });

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells?.validUntil).toBeInstanceOf(Date);
      expect(keells?.validUntil!.getFullYear()).toBe(2026);
      expect(keells?.description).not.toContain("(");
    });

    it("skips detail-page fetch when listing pass already has validUntil (AC4)", async () => {
      vi.mocked(fetchHtml).mockResolvedValueOnce(SINGLE_OFFER_CARD_WITH_DATE_HTML);
      vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells?.validUntil).toBeInstanceOf(Date);
      expect(keells!.validUntil!.getFullYear()).toBe(2026);
      expect(keells!.validUntil!.getMonth()).toBe(11); // December = 11

      // The only fetch that should have happened for the detail page's sourceUrl
      // is none — it should never appear as a fetchHtml argument.
      const calledUrls = vi.mocked(fetchHtml).mock.calls.map((c) => c[0]);
      expect(calledUrls).not.toContain(
        "https://www.peoplesbank.lk/promotion/keells-30-off-credit/",
      );
    });

    it("detail page with no validity line leaves validUntil undefined (AC5)", async () => {
      mockPages({
        "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML,
        "promotion/keells-30-off-credit/": DETAIL_PAGE_NO_VALIDITY_HTML,
      });

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells).toBeDefined();
      expect(keells?.validUntil).toBeUndefined();
    });

    it("detail-page fetch failure is caught and offer still returned with other fields (AC6)", async () => {
      mockPages({
        "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML,
        "promotion/keells-30-off-credit/": new Error("HTTP 500"),
      });

      const offers = await scrape();

      const keells = offers.find((o) => o.merchant === "Keells");
      expect(keells).toBeDefined();
      expect(keells?.validUntil).toBeUndefined();
      expect(keells?.merchant).toBe("Keells");
      expect(keells?.discountPercentage).toBe(30);
    });
  });
});

// ── Spec 090 (AC5, AC6) + spec 083 (AC6) ─────────────────────────────────────
const STRUCTURED_OFFER_CARD_HTML = (spanInner: string) => `
<!DOCTYPE html><html><body>
<section>
  <article class="offer-card" role="article">
    <div class="discount-badge">30%</div>
    <div class="offer-image">
      <a href="https://www.peoplesbank.lk/promotion/arpico-30-off-credit/"><img src="https://www.peoplesbank.lk/a.jpg" alt="Arpico" /></a>
    </div>
    <div class="card-content">
      <div class="promo-short fw-medium">Arpico</div>
      <div class="meta"><span class="merchant-name">${spanInner}</span></div>
    </div>
  </article>
</section>
</body></html>`;

describe("peoples_bank scraper — structured descriptions (spec 090)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps <br>-separated lines with no tags or entities (AC5, AC6)", async () => {
    vi.mocked(fetchHtml).mockResolvedValueOnce(
      STRUCTURED_OFFER_CARD_HTML(
        "30% off on Fresh Vegetables &amp; Fruit<br>Minimum Bill Value&nbsp;- Rs.4,000/-<br/>Maximum Discount - Rs.1,000/- ...See more",
      ),
    );
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();
    const arpico = offers.find((o) => o.merchant === "Arpico");

    expect(arpico?.description).toBe(
      "30% off on Fresh Vegetables & Fruit\nMinimum Bill Value - Rs.4,000/-\nMaximum Discount - Rs.1,000/-",
    );
    expect(arpico?.description).not.toMatch(/<[^>]+>|&nbsp;|&amp;/);
  });

  it("keeps a description longer than 300 chars (spec 083 AC6)", async () => {
    const long = "Valid at all outlets island-wide for People's Bank Credit Cardholders. ".repeat(8);
    vi.mocked(fetchHtml).mockResolvedValueOnce(STRUCTURED_OFFER_CARD_HTML(long));
    vi.mocked(fetchHtml).mockResolvedValue(NO_PROMOTIONS_HTML);

    const offers = await scrape();
    const arpico = offers.find((o) => o.merchant === "Arpico");

    expect(arpico!.description!.length).toBeGreaterThan(300);
    expect(arpico!.description!.length).toBeLessThanOrEqual(2000);
  });
});

// ── Spec 096 / issue #225: request timeouts, retries, bounded detail phase ──

/** A listing page with `n` undated offers, each linking to its own detail page. */
function manyUndatedOffersHtml(n: number, prefix = "merchant"): string {
  const cards = Array.from({ length: n }, (_, i) => `
  <article class="offer-card">
    <div class="discount-badge">${10 + i}%</div>
    <div class="offer-image"><a href="https://www.peoplesbank.lk/promotion/${prefix}-${i}/"><img src="https://www.peoplesbank.lk/${i}.jpg" alt="" /></a></div>
    <div class="card-content">
      <div class="promo-short fw-medium">${prefix} ${i}</div>
      <div class="meta"><span class="merchant-name">Discount on all items</span></div>
    </div>
  </article>`).join("");
  return `<!DOCTYPE html><html><body><section>${cards}</section></body></html>`;
}

const calledUrls = () => vi.mocked(fetchHtml).mock.calls.map((c) => c[0]);
const isDetailUrl = (u: string) => u.includes("/promotion/") && !u.includes("promotion-category");

describe("peoples_bank scraper — request limits (spec 096 / issue #225)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("fetches every category listing before any detail page (AC2)", async () => {
    mockPages({ "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML });

    await scrape();

    const urls = calledUrls();
    const firstDetail = urls.findIndex(isDetailUrl);
    const lastListing = urls.map((u) => !isDetailUrl(u)).lastIndexOf(true);
    expect(firstDetail).toBeGreaterThan(-1);
    expect(lastListing).toBe(7); // all 8 categories first
    expect(firstDetail).toBeGreaterThan(lastListing);
  });

  it("passes the category and detail timeouts to fetchHtml (AC3)", async () => {
    mockPages({ "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML });

    await scrape();

    const calls = vi.mocked(fetchHtml).mock.calls;
    const listing = calls.find((c) => c[0].includes("promotion-category/restaurants"));
    const detail = calls.find((c) => isDetailUrl(c[0]));
    expect(listing?.[2]).toEqual({ timeoutMs: DEFAULT_LIMITS.categoryTimeoutMs });
    expect(detail?.[2]).toEqual({ timeoutMs: DEFAULT_LIMITS.detailTimeoutMs });
  });

  it("retries a category after a timeout and keeps its offers (AC4)", async () => {
    let restaurantCalls = 0;
    vi.mocked(fetchHtml).mockImplementation(async (url: string) => {
      if (url.includes("promotion-category/restaurants")) {
        restaurantCalls++;
        if (restaurantCalls === 1) throw new FetchTimeoutError(url, 30_000);
        return OFFER_CARD_HTML;
      }
      return NO_PROMOTIONS_HTML;
    });

    const offers = await scrape();

    expect(restaurantCalls).toBe(2);
    expect(offers.find((o) => o.merchant === "Keells")).toBeDefined();
  });

  it("retries 'fetch failed' up to categoryMaxAttempts with linear backoff (AC4)", async () => {
    const { sleep } = await import("../utils/http");
    mockPages({ "promotion-category/travel": new TypeError("fetch failed") });

    await scrape();

    const travelCalls = calledUrls().filter((u) => u.includes("promotion-category/travel"));
    expect(travelCalls).toHaveLength(DEFAULT_LIMITS.categoryMaxAttempts);
    const sleeps = vi.mocked(sleep).mock.calls.map((c) => c[0]);
    expect(sleeps).toContain(DEFAULT_LIMITS.categoryRetryBackoffMs);
    expect(sleeps).toContain(DEFAULT_LIMITS.categoryRetryBackoffMs * 2);
  });

  it("does not retry a non-transient HTTP 404 (AC5)", async () => {
    mockPages({ "promotion-category/travel": new Error("HTTP 404 fetching x") });

    await scrape();

    expect(calledUrls().filter((u) => u.includes("promotion-category/travel"))).toHaveLength(1);
  });

  it("regression: 5 categories fail with 'fetch failed' → partial offers, warning names them, no throw (AC6, AC10)", async () => {
    const failing = ["online-stores", "home-care-electronics", "travel", "auto-mobile", "installments"];
    mockPages({
      "promotion-category/restaurants": OFFER_CARD_HTML,
      ...Object.fromEntries(failing.map((s) => [`/${s}/`, new TypeError("fetch failed")])),
    });

    const offers = await scrape();

    expect(offers.map((o) => o.merchant)).toEqual(expect.arrayContaining(["Keells", "Softlogic Glomark"]));
    const warnings = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    const summary = warnings.find((w) => w.includes("categories failed"));
    expect(summary).toContain("5/8");
    failing.forEach((s) => expect(summary).toContain(s));
  });

  it("stops detail-page enrichment after N consecutive failures and still returns every offer (AC7)", async () => {
    mockPages({
      "promotion-category/restaurants": manyUndatedOffersHtml(6),
      "/promotion/merchant-": new TypeError("fetch failed"),
    });

    const offers = await scrape();

    expect(calledUrls().filter(isDetailUrl)).toHaveLength(DEFAULT_LIMITS.detailMaxConsecutiveFailures);
    expect(offers.filter((o) => o.merchant.startsWith("merchant"))).toHaveLength(6);
    const warnings = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(warnings.some((w) => w.includes("stopped detail-page enrichment early"))).toBe(true);
  });

  it("a successful detail fetch resets the consecutive-failure counter (AC7)", async () => {
    vi.mocked(fetchHtml).mockImplementation(async (url: string) => {
      if (url.includes("promotion-category/restaurants")) return manyUndatedOffersHtml(6);
      const m = url.match(/merchant-(\d+)/);
      if (m) {
        if (Number(m[1]) === 2) return "<html><body>ok</body></html>";
        throw new TypeError("fetch failed");
      }
      return NO_PROMOTIONS_HTML;
    });

    await scrape();

    // fail, fail, ok (reset), fail, fail, fail → stops; all 6 tried
    expect(calledUrls().filter(isDetailUrl)).toHaveLength(6);
  });

  it("skips detail pages once the time budget is spent (AC8)", async () => {
    mockPages({ "promotion-category/restaurants": manyUndatedOffersHtml(4) });

    const offers = await scrape({ detailBudgetMs: 0 });

    expect(calledUrls().filter(isDetailUrl)).toHaveLength(0);
    expect(offers.filter((o) => o.merchant.startsWith("merchant"))).toHaveLength(4);
  });

  it("logs URL and latency for each category and detail fetch (AC9)", async () => {
    mockPages({ "promotion-category/restaurants": SINGLE_OFFER_CARD_NO_DATE_HTML });

    await scrape();

    const logs = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    expect(logs.some((l) => /category promotion-category\/restaurants \S+restaurants\S* ok in \d+ms/.test(l))).toBe(true);
    expect(logs.some((l) => /detail \S+keells-30-off-credit\/ ok in \d+ms/.test(l))).toBe(true);
    expect(logs.some((l) => /detail pages: 1 ok, 0 failed, 0 skipped of 1/.test(l))).toBe(true);
  });

  it("logs the undici cause code on a failed fetch (AC9)", async () => {
    const err = new TypeError("fetch failed");
    (err as Error & { cause?: unknown }).cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    mockPages({ "promotion-category/travel": err });

    await scrape();

    const errors = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" "));
    expect(errors.some((e) => e.includes("travel") && e.includes("fetch failed (cause: UND_ERR_SOCKET)"))).toBe(true);
  });

  describe("isRetryableError (AC4, AC5)", () => {
    it.each([
      [new FetchTimeoutError("u", 1), true],
      [new TypeError("fetch failed"), true],
      [new Error("HTTP 503 fetching u"), true],
      [new Error("HTTP 429 fetching u"), true],
      [new Error("HTTP 404 fetching u"), false],
      [new Error("HTTP 403 fetching u"), false],
    ])("%s → %s", (err, expected) => {
      expect(isRetryableError(err)).toBe(expected);
    });
  });

  describe("describeError (AC9)", () => {
    it("uses the cause message when there is no code", () => {
      const err = new TypeError("fetch failed");
      (err as Error & { cause?: unknown }).cause = new Error("getaddrinfo ENOTFOUND");
      expect(describeError(err)).toBe("fetch failed (cause: getaddrinfo ENOTFOUND)");
    });
    it("returns the plain message without a cause, and stringifies non-errors", () => {
      expect(describeError(new Error("HTTP 500"))).toBe("HTTP 500");
      expect(describeError("boom")).toBe("boom");
    });
  });
});

// ── Spec 102: WAF block page + cookie banner / section-heading junk ─────────

/** The F5 BIG-IP page the site serves cloud IPs, with HTTP 200 (2026-12-17). */
const WAF_BLOCK_HTML =
  "<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. " +
  "Please consult with your administrator.<br><br>Your support ID is: 1234567890<br><br>" +
  '<a href="javascript:history.back();">[Go Back]</a></body></html>';

/** The installments page as stored on 2026-12-16: cookie banner + a section heading. */
const INSTALLMENTS_JUNK_HTML = `
<!DOCTYPE html><html><body>
  <div class="cookie-banner">
    <h3>Your Privacy is Important to Us</h3>
    <p>We use cookies to enhance your browsing experience, improve website functionality,
       strengthen security, and analyze website performance. You can accept all cookies or
       manage your cookie preferences at any time.</p>
  </div>
  <div class="cookie-consent-v2">
    <h4>Cookie settings for this site</h4>
    <p>We use cookies so the site works. Manage your cookie preferences below.</p>
  </div>
  <section>
    <h3>General Merchants</h3>
    <p>Solar / Electronics / Mobile Phones / Jewellery / Auto Care &amp; Spare Parts/ Home Appliances</p>
  </section>
  <section>
    <h3>Abans 0% Installment Plan</h3>
    <p>0% interest for 12 months on People's Bank credit cards. Valid till 31st December 2026.</p>
  </section>
</body></html>`;

describe("peoples_bank scraper — WAF block page and junk (spec 102)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("isWafBlockPage detects the F5 page and not a normal listing", () => {
    expect(isWafBlockPage(WAF_BLOCK_HTML)).toBe(true);
    expect(isWafBlockPage(OFFER_CARD_HTML)).toBe(false);
    expect(isWafBlockPage(NO_PROMOTIONS_HTML)).toBe(false);
  });

  it("AC1/AC2: a blocked listing page is re-fetched through the proxy and parsed", async () => {
    mockPages({ "promotion-category/restaurants": WAF_BLOCK_HTML });
    vi.mocked(fetchHtmlWithProxyFallback).mockResolvedValue(OFFER_CARD_HTML);

    const offers = await scrape();

    const proxied = vi.mocked(fetchHtmlWithProxyFallback).mock.calls;
    expect(proxied).toHaveLength(1);
    expect(proxied[0]![0]).toContain("promotion-category/restaurants");
    expect(proxied[0]![1]).toBe("peoples_bank");
    // the direct-fetch callback reports the block so the proxy logs why
    await expect(proxied[0]![2]()).rejects.toBeInstanceOf(WafBlockedError);
    expect(offers.length).toBeGreaterThan(0);
  });

  it("AC3: unblocked pages never touch the proxy", async () => {
    mockPages({ "promotion-category/restaurants": OFFER_CARD_HTML });
    await scrape();
    expect(fetchHtmlWithProxyFallback).not.toHaveBeenCalled();
  });

  it("AC4: a block page from the proxy too fails the category instead of reading as 0 offers", async () => {
    mockPages({ "promotion-category/restaurants": WAF_BLOCK_HTML });
    vi.mocked(fetchHtmlWithProxyFallback).mockResolvedValue(WAF_BLOCK_HTML);

    const offers = await scrape();

    expect(offers).toEqual([]);
    const errors = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" "));
    expect(errors.some((e) => e.includes("restaurants") && e.includes("Request Rejected"))).toBe(true);
    const warnings = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(warnings.some((w) => w.includes("categories failed") && w.includes("restaurants"))).toBe(true);
  });

  it("AC4: with no proxy configured a blocked category fails once, with no retry", async () => {
    mockPages({ "promotion-category/restaurants": WAF_BLOCK_HTML });
    vi.mocked(fetchHtmlWithProxyFallback).mockRejectedValue(
      new Error("Direct fetch failed for x and no proxy provider is configured for peoples_bank"),
    );

    await scrape();

    const restaurantCalls = vi
      .mocked(fetchHtml)
      .mock.calls.filter((c) => String(c[0]).includes("promotion-category/restaurants"));
    expect(restaurantCalls).toHaveLength(1);
  });

  it("isRetryableError: WAF blocks and missing proxies are not retried; transient errors still are", () => {
    expect(isRetryableError(new WafBlockedError("u", "proxy"))).toBe(false);
    expect(isRetryableError(new Error("Direct fetch failed for u and no proxy provider is configured for peoples_bank"))).toBe(false);
    expect(isRetryableError(new Error("HTTP 503"))).toBe(true);
    expect(isRetryableError(new Error("fetch failed"))).toBe(true);
  });

  it("AC5/AC6: drops the cookie banner and the General Merchants heading, keeps the real offer", async () => {
    mockPages({ installments: INSTALLMENTS_JUNK_HTML });

    const offers = await scrape();
    const titles = offers.map((o) => o.title);

    expect(titles).toContain("Abans 0% Installment Plan");
    expect(titles).not.toContain("Your Privacy is Important to Us");
    expect(titles).not.toContain("General Merchants");
    expect(titles).not.toContain("Cookie settings for this site");
  });

  it("isCookieBannerText matches consent copy only", () => {
    expect(isCookieBannerText("We use cookies to enhance your browsing experience.")).toBe(true);
    expect(isCookieBannerText("You can accept all cookies at any time.")).toBe(true);
    expect(isCookieBannerText("Free cookies with every coffee at Barista")).toBe(false);
    expect(isCookieBannerText(undefined)).toBe(false);
  });

  it("denylist includes the two headings seen live", () => {
    expect(KNOWN_NAV_HEADINGS.has("your privacy is important to us")).toBe(true);
    expect(KNOWN_NAV_HEADINGS.has("general merchants")).toBe(true);
  });
});
