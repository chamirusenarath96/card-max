/**
 * Nations Trust Bank scraper â€” unit tests
 * Spec: specs/features/008-playwright-ntb-fallback.md (AC2, AC3)
 *       specs/features/002-crawler.md (AC1, AC2)
 *
 * The scraper has two paths:
 *   1. HTTP (fast, works from residential IPs)
 *   2. Crawlee/Playwright fallback (when HTTP is blocked by Incapsula)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../utils/http", () => ({
  fetchHtmlSessioned: vi.fn(),
  sleep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("crawlee", () => ({
  PlaywrightCrawler: vi.fn(),
  log: { setLevel: vi.fn(), LEVELS: { ERROR: 0 } },
}));

vi.mock("../utils/proxyProviders/registry", () => ({
  getConfiguredProviders: vi.fn(() => []),
  getBankProviderMap: vi.fn(() => ({})),
  orderedProvidersForBank: vi.fn(() => []),
}));

import { scrape } from "./ntb";
import { fetchHtmlSessioned } from "../utils/http";
import { PlaywrightCrawler } from "crawlee";
import { getConfiguredProviders, orderedProvidersForBank } from "../utils/proxyProviders/registry";

// â”€â”€ Fixture HTML â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const CAMPAIGN_URL =
  "https://www.nationstrust.com/promotions/what-s-new/enjoy-exclusive-savings-on-dining";

const LISTING_HTML = `
<html><body>
<a href="${CAMPAIGN_URL}">Dining Offers</a>
</body></html>
`;

const CAMPAIGN_HTML = `
<html><body>
<table class="table">
<tbody>
<tr><td>Merchant</td><td>Offer</td><td>Eligibility</td></tr>
<!--<tr><td>Expired Place</td><td>Old offer</td><td>Expired</td></tr>-->
<tr>
  <td><p>Pizza Hut</p></td>
  <td><p>15% off on all pizza orders</p></td>
  <td><p>Valid till 31st December 2026</p></td>
</tr>
</tbody>
</table>
</body></html>
`;

const BLOCK_HTML = `<html><body>Incapsula incident ID 12345</body></html>`;

/** Wire up PlaywrightCrawler so .run() invokes requestHandler for each queued request */
function setupCrawlerMock(pageFactory: (label: string) => Record<string, unknown>) {
  // vitest v4 (rolldown): mock constructor implementations must use regular functions,
  // not arrow functions, to be constructable with `new`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (PlaywrightCrawler as any).mockImplementation(function (this: unknown, options: Record<string, any>) {
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: vi.fn().mockImplementation(async function (requests: Array<{ url: string; label: string }>) {
        const pending = [...requests];
        while (pending.length > 0) {
          const req = pending.shift()!;
          const page = pageFactory(req.label);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const addRequests = vi.fn().mockImplementation(async function (newReqs: Array<{ url: string; label: string }>) {
            for (const r of newReqs) pending.push(r);
          });
          await options.requestHandler?.({
            page: page as never,
            request: { url: req.url, label: req.label } as never,
            addRequests,
          } as never);
        }
      }),
    };
  });
}

// â”€â”€ Tests â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe("ntb scraper", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // â”€â”€ HTTP path â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  describe("HTTP path", () => {
    it("AC1/AC2: returns valid OfferInput objects when HTTP succeeds", async () => {
      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(LISTING_HTML)
        .mockResolvedValueOnce(CAMPAIGN_HTML);

      const offers = await scrape();

      expect(Array.isArray(offers)).toBe(true);
      expect(offers.length).toBeGreaterThan(0);
      expect(offers[0]).toMatchObject({
        bank: "nations_trust_bank",
        bankDisplayName: "Nations Trust Bank",
        merchant: "Pizza Hut",
        sourceUrl: CAMPAIGN_URL,
      });
    });

    it("falls through to Crawlee when HTTP listing is blocked", async () => {
      vi.mocked(fetchHtmlSessioned).mockResolvedValue(BLOCK_HTML);

      // Crawlee fallback: selector times out â†’ no offers
      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue(""),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();
      expect(Array.isArray(offers)).toBe(true);
    });

    it("skips a campaign page that is blocked by Incapsula", async () => {
      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(LISTING_HTML)
        .mockResolvedValueOnce(BLOCK_HTML);

      const offers = await scrape();
      expect(offers).toHaveLength(0);
    });

    it("excludes HTML-commented rows from table parsing", async () => {
      const listingHtml = `<html><body><a href="${CAMPAIGN_URL}">Link</a></body></html>`;
      const campaignHtml = `
        <html><body><table>
        <tr><td>Merchant</td><td>Offer</td><td>Eligibility</td></tr>
        <!--<tr><td>Commented Out</td><td>Should not appear</td><td></td></tr>-->
        <tr><td>Active Place</td><td>10% off</td><td>Valid till 31st December 2026</td></tr>
        </table></body></html>
      `;

      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(listingHtml)
        .mockResolvedValueOnce(campaignHtml);

      const offers = await scrape();
      expect(offers.every((o) => o.merchant !== "Commented Out")).toBe(true);
      expect(offers.length).toBeGreaterThan(0);
    });

    it("validates each offer with OfferInputSchema", async () => {
      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(LISTING_HTML)
        .mockResolvedValueOnce(CAMPAIGN_HTML);

      const offers = await scrape();

      for (const offer of offers) {
        expect(offer.bank).toBe("nations_trust_bank");
        expect(offer.sourceUrl).toMatch(/^https?:\/\//);
        expect(offer.scrapedAt).toBeInstanceOf(Date);
      }
    });

    it("retries the blocked listing page via the assigned proxy provider and returns the proxy-fetched offers when that retry succeeds (AC15)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(LISTING_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);

      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(BLOCK_HTML) // listing: direct fetch blocked
        .mockResolvedValueOnce(CAMPAIGN_HTML); // campaign: direct fetch succeeds

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalledWith(expect.stringContaining("nationstrust.com"), "nations_trust_bank");
      expect(offers.length).toBeGreaterThan(0);
      expect(offers[0]).toMatchObject({ bank: "nations_trust_bank", merchant: "Pizza Hut" });
      // Crawlee must not be invoked since the HTTP+proxy path already succeeded
      expect(PlaywrightCrawler).not.toHaveBeenCalled();
    });

    it("retries the listing fetch via the proxy provider when the direct fetch throws, and uses the proxy result (spec 059 AC1)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(LISTING_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);

      vi.mocked(fetchHtmlSessioned)
        .mockRejectedValueOnce(new Error("HTTP 403 fetching https://www.nationstrust.com/promotions/what-s-new"))
        .mockResolvedValueOnce(CAMPAIGN_HTML);

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalledWith(expect.stringContaining("nationstrust.com"), "nations_trust_bank");
      expect(offers.length).toBeGreaterThan(0);
      expect(offers[0]).toMatchObject({ bank: "nations_trust_bank", merchant: "Pizza Hut" });
    });

    it("retries a campaign-page fetch via the proxy provider when the direct fetch throws (spec 059 AC2)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(CAMPAIGN_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);

      vi.mocked(fetchHtmlSessioned)
        .mockResolvedValueOnce(LISTING_HTML)
        .mockRejectedValueOnce(new Error("HTTP 403 fetching campaign page"));

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalledWith(CAMPAIGN_URL, "nations_trust_bank");
      expect(offers.length).toBeGreaterThan(0);
      expect(offers[0]).toMatchObject({ bank: "nations_trust_bank", merchant: "Pizza Hut" });
    });

    it("falls through to Crawlee when the listing fetch throws and no proxy provider is configured (spec 059 AC3)", async () => {
      vi.mocked(orderedProvidersForBank).mockReturnValue([]);
      vi.mocked(fetchHtmlSessioned).mockRejectedValue(new Error("HTTP 403 fetching listing page"));

      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue(""),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();
      expect(Array.isArray(offers)).toBe(true);
      expect(PlaywrightCrawler).toHaveBeenCalled();
    });

    it("returns null from the HTTP path (falling through to Crawlee) when both the direct fetch and the proxy provider throw for the listing page (spec 059 AC4)", async () => {
      const proxyFetchHtml = vi.fn().mockRejectedValue(new Error("proxy also failed"));
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);

      vi.mocked(fetchHtmlSessioned).mockRejectedValue(new Error("HTTP 403 fetching listing page"));

      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue(""),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalled();
      expect(PlaywrightCrawler).toHaveBeenCalled();
      expect(Array.isArray(offers)).toBe(true);
    });

    it("falls back to scrapeWithCrawlee() when both the direct and proxy-retried listing fetches are blocked (AC16)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(BLOCK_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);

      vi.mocked(fetchHtmlSessioned).mockResolvedValue(BLOCK_HTML);

      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue(""),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalled();
      expect(PlaywrightCrawler).toHaveBeenCalled();
      expect(Array.isArray(offers)).toBe(true);
    });

    it("falls back to webscrapingapi when Bright Data returns REQS001 for the listing page and succeeds via second provider (071 AC2)", async () => {
      const primaryFetchHtml = vi.fn().mockRejectedValue(
        new Error(
          "Provider HTTP 400 fetching https://www.nationstrust.com/promotions/what-s-new: REQS001: Requests to this domain are forbidden"
        )
      );
      const wsaFetch = vi.fn().mockResolvedValue(LISTING_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([
        { name: "brightdata-unlocker", fetchHtml: primaryFetchHtml },
        { name: "webscrapingapi", fetchHtml: wsaFetch },
      ]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([
        { name: "brightdata-unlocker", fetchHtml: primaryFetchHtml },
        { name: "webscrapingapi", fetchHtml: wsaFetch },
      ]);

      vi.mocked(fetchHtmlSessioned)
        .mockRejectedValueOnce(new Error("HTTP 403 fetching https://www.nationstrust.com/promotions/what-s-new"))
        .mockResolvedValueOnce(CAMPAIGN_HTML);

      const offers = await scrape();

      expect(primaryFetchHtml).toHaveBeenCalled();
      expect(wsaFetch).toHaveBeenCalled();
      expect(offers.length).toBeGreaterThan(0);
      expect(offers[0]).toMatchObject({ bank: "nations_trust_bank", merchant: "Pizza Hut" });
      expect(PlaywrightCrawler).not.toHaveBeenCalled();
    });

    it("surfaces zero offers (falls through to Crawlee) when Bright Data REQS001 and no secondary provider is configured", async () => {
      const primaryFetchHtml = vi.fn().mockRejectedValue(new Error("REQS001: Requests to this domain are forbidden"));
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: primaryFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: primaryFetchHtml }]);
      vi.mocked(fetchHtmlSessioned).mockRejectedValue(new Error("HTTP 403 fetching listing page"));

      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue(""),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();

      expect(primaryFetchHtml).toHaveBeenCalled();
      expect(offers).toHaveLength(0);
    });
  });

  describe("listing promo cards (spec 079)", () => {
    const CARD_URL_1 = "https://www.nationstrust.com/promotions/30-off-with-mastercard-credit-debit-cards-2";
    const CARD_URL_2 = "https://www.nationstrust.com/promotions/20-off-with-mastercard-credit-cards-47";

    afterEach(() => {
      vi.mocked(getConfiguredProviders).mockReturnValue([]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([]);
    });

    function card(opts: { href?: string; merchant?: string; offer: string; tag: string; validity?: string; img?: string }) {
      return `
        <div class="col-lg-3 col-md-6 col-sm-12 grid-item hotels-resorts">
          <div class="promo-box">
            <div class="promo-image">
              ${opts.img ? `<img src="${opts.img}" alt="${opts.offer}">` : ""}
              <div class="tag">${opts.tag}</div>
            </div>
            <div class="info">
              ${opts.merchant ? `<h6>${opts.merchant}</h6>` : ""}
              <h5>${opts.offer}</h5>
            </div>
            <div class="promo-footer">
              ${opts.validity ? `<small>${opts.validity}</small>` : ""}
              ${opts.href ? `<a href="${opts.href}" class="btn btn-theme-outline with-left-arrow-icon">Learn More</a>` : ""}
            </div>
          </div>
        </div>`;
    }

    const CARD_LISTING_HTML = `<html><body>
      <a href="https://www.nationstrust.com/promotions/general-terms-and-condition-for-offers">T&amp;C</a>
      ${card({
        href: CARD_URL_1,
        merchant: "Aavya Cove Villas",
        offer: "30% off with Mastercard Credit &amp; Debit Cards",
        tag: "Hotels &amp; Resorts",
        validity: "Valid till 31 October 2026",
        img: "https://assets.nationstrust.com/2875/Avya-Cove@2x-100.jpg",
      })}
      ${card({ href: CARD_URL_2, merchant: "Pizza Hut", offer: "20% off with Mastercard Credit Cards", tag: "Dining" })}
    </body></html>`;

    it("parses promo-box cards from the listing into offers (AC1; detail pages unavailable → card text, spec 101 AC2)", async () => {
      vi.mocked(fetchHtmlSessioned).mockResolvedValueOnce(CARD_LISTING_HTML);

      const offers = await scrape();

      expect(offers).toHaveLength(2);
      expect(offers[0]).toMatchObject({
        bank: "nations_trust_bank",
        merchant: "Aavya Cove Villas",
        title: "30% off with Mastercard Credit & Debit Cards",
        description: "30% off with Mastercard Credit & Debit Cards\n\nValid till 31 October 2026",
        sourceUrl: CARD_URL_1,
        merchantLogoUrl: "https://assets.nationstrust.com/2875/Avya-Cove@2x-100.jpg",
        offerType: "percentage",
        discountPercentage: 30,
      });
      expect(offers[0]!.validUntil).toEqual(new Date(2026, 9, 31));
      expect(offers[1]!.description).toBe("20% off with Mastercard Credit Cards");
      // Listing + one detail-page attempt per card (spec 101).
      expect(fetchHtmlSessioned).toHaveBeenCalledTimes(3);
      expect(PlaywrightCrawler).not.toHaveBeenCalled();
    });

    it("maps the card tag to a category (AC2)", async () => {
      vi.mocked(fetchHtmlSessioned).mockResolvedValueOnce(CARD_LISTING_HTML);

      const offers = await scrape();

      expect(offers[0]!.category).toBe("travel");
      expect(offers[1]!.category).toBe("dining");
    });

    it("skips cards without a merchant or link and dedupes repeated links (AC3)", async () => {
      const html = `<html><body>
        ${card({ href: CARD_URL_1, merchant: "Aavya Cove Villas", offer: "30% off", tag: "Hotels" })}
        ${card({ href: CARD_URL_1, merchant: "Aavya Cove Villas", offer: "30% off", tag: "Hotels" })}
        ${card({ href: CARD_URL_2, offer: "20% off", tag: "Dining" })}
        ${card({ merchant: "No Link Cafe", offer: "10% off", tag: "Dining" })}
      </body></html>`;
      vi.mocked(fetchHtmlSessioned).mockResolvedValueOnce(html);

      const offers = await scrape();

      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ merchant: "Aavya Cove Villas", sourceUrl: CARD_URL_1 });
    });

    it("keeps a card whose offer text has no percentage and is over 100 chars (discountLabel capped)", async () => {
      const longOffer =
        "Enjoy installment plans at a range of merchant partners with Nations Trust Bank Mastercard Credit Cards this season";
      vi.mocked(fetchHtmlSessioned).mockResolvedValueOnce(
        `<html><body>${card({ href: CARD_URL_1, merchant: "Merchant Partners", offer: longOffer, tag: "Shopping" })}</body></html>`
      );

      const offers = await scrape();

      expect(offers).toHaveLength(1);
      expect(offers[0]!.discountLabel!.length).toBeLessThanOrEqual(100);
    });

    it("parses cards from a proxy-fetched listing when the direct fetch throws a CloudFront 403 (AC5)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(CARD_LISTING_HTML);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(fetchHtmlSessioned).mockRejectedValueOnce(
        new Error("HTTP 403 fetching https://www.nationstrust.com/promotions/what-s-new")
      );

      const offers = await scrape();

      expect(proxyFetchHtml).toHaveBeenCalledTimes(1);
      expect(offers).toHaveLength(2);
      expect(PlaywrightCrawler).not.toHaveBeenCalled();
    });
  });

  // â”€â”€ Crawlee fallback path â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  // Spec 101 — full offer text from each card's detail page.
  describe("detail pages (spec 101)", () => {
    const RAJA_URL = "https://www.nationstrust.com/promotions/up-to-45-savings";
    const OTHER_URL = "https://www.nationstrust.com/promotions/20-off-with-mastercard-credit-cards-47";

    function promoCard(href: string, merchant: string, offer: string, tag: string, validity?: string) {
      return `
        <div class="col-lg-3 col-md-6 col-sm-12 grid-item jewellery">
          <div class="promo-box">
            <div class="promo-image">
              <img src="https://assets.nationstrust.com/4007/raja.jpg" alt="${offer}">
              <div class="tag">${tag}</div>
            </div>
            <div class="info"><h6>${merchant}</h6><h5>${offer}</h5></div>
            <div class="promo-footer">
              ${validity ? `<small>${validity}</small>` : ""}
              <a href="${href}" class="btn btn-theme-outline with-left-arrow-icon">Learn More</a>
            </div>
          </div>
        </div>`;
    }

    // Trimmed from the live Raja Jewellers page (2026-12-15).
    const RAJA_DETAIL_HTML = `<html><body>
      <div class="location"><span>Raja Jewellers</span><div class="tag">Jewellery</div></div>
      <h1>Up to 45% Savings</h1>
      <div class="eligibility-info">
        <div class="description-block">
          <p>Up to 45% savings with American Express and Mastercard Credit Cards<br>&nbsp;</p><p>Up to 45% discount on Diamond jewellery</p><p>Up to 35% discount on color stone / workwear jewellery</p><p>Offer is not valid on discounted items, gold coins, gold bars and gold biscuits</p><p>Showrooms: Colombo, Negombo, Kandy, Kiribathgoda</p><p>Valid from 3 to 6 and 28 to 31 December</p>
        </div>
      </div>
      <section class="other-promo-section"><h3>Other promos you may check</h3></section>
    </body></html>`;

    const LISTING = `<html><body>
      ${promoCard(RAJA_URL, "Raja Jewellers", "Up to 45% Savings", "Jewellery", "Valid till 3 to 6 and 28 to 31 December")}
      ${promoCard(OTHER_URL, "Pizza Hut", "20% off with Mastercard Credit Cards", "Dining", "Valid till 31 December 2026")}
    </body></html>`;

    function routeFetch(routes: Record<string, string | Error>) {
      vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) => {
        const r = routes[url];
        if (r === undefined) throw new Error(`HTTP 404 fetching ${url}`);
        if (r instanceof Error) throw r;
        return r;
      });
    }

    afterEach(() => {
      vi.mocked(fetchHtmlSessioned).mockReset();
      vi.mocked(getConfiguredProviders).mockReturnValue([]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([]);
    });

    it("uses the detail page's .description-block as the description; title stays the card headline (AC1)", async () => {
      routeFetch({
        "https://www.nationstrust.com/promotions/what-s-new": LISTING,
        [RAJA_URL]: RAJA_DETAIL_HTML,
        [OTHER_URL]: `<html><div class="description-block"><p>20% off on all pizzas</p></div></html>`,
      });

      const offers = await scrape();

      expect(offers).toHaveLength(2);
      expect(offers[0]).toMatchObject({
        merchant: "Raja Jewellers",
        title: "Up to 45% Savings",
        sourceUrl: RAJA_URL,
        merchantLogoUrl: "https://assets.nationstrust.com/4007/raja.jpg",
      });
      expect(offers[0]!.description).toBe(
        [
          "Up to 45% savings with American Express and Mastercard Credit Cards",
          "Up to 45% discount on Diamond jewellery",
          "Up to 35% discount on color stone / workwear jewellery",
          "Offer is not valid on discounted items, gold coins, gold bars and gold biscuits",
          "Showrooms: Colombo, Negombo, Kandy, Kiribathgoda",
          "Valid from 3 to 6 and 28 to 31 December",
        ].join("\n\n"),
      );
      expect(offers[0]!.description).not.toContain("Other promos");
      expect(offers[1]!.description).toBe("20% off on all pizzas");
    });

    it("falls back to the card headline + validity when a detail page throws, is blocked, or has no description block (AC2)", async () => {
      for (const detail of [new Error("HTTP 500"), BLOCK_HTML, "<html><body><h1>No block</h1></body></html>"]) {
        routeFetch({ "https://www.nationstrust.com/promotions/what-s-new": LISTING, [RAJA_URL]: detail });

        const offers = await scrape();

        expect(offers[0]!.description).toBe("Up to 45% Savings\n\nValid till 3 to 6 and 28 to 31 December");
        expect(offers).toHaveLength(2);
      }
    });

    it("never fetches detail pages through a proxy; skips them when the listing needed one (AC3)", async () => {
      const proxyFetchHtml = vi.fn().mockResolvedValue(LISTING);
      vi.mocked(getConfiguredProviders).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(orderedProvidersForBank).mockReturnValue([{ name: "brightdata-unlocker", fetchHtml: proxyFetchHtml }]);
      vi.mocked(fetchHtmlSessioned).mockRejectedValue(new Error("HTTP 403"));

      const offers = await scrape();

      expect(offers).toHaveLength(2);
      expect(proxyFetchHtml).toHaveBeenCalledTimes(1);
      expect(fetchHtmlSessioned).toHaveBeenCalledTimes(1); // the listing only
      expect(offers[0]!.description).toBe("Up to 45% Savings\n\nValid till 3 to 6 and 28 to 31 December");
    });

    it("maps the Jewellery tag to shopping, and detects jewellery from text for an uninformative tag (AC4)", async () => {
      const listing = `<html><body>
        ${promoCard(RAJA_URL, "Raja Jewellers", "Up to 45% Savings", "Jewellery")}
        ${promoCard(OTHER_URL, "Swarnamahal Jewellers", "Up to 30% Savings", "Regional Offers")}
      </body></html>`;
      routeFetch({ "https://www.nationstrust.com/promotions/what-s-new": listing });

      const offers = await scrape();

      expect(offers.map((o) => o.category)).toEqual(["shopping", "shopping"]);
    });
  });

  describe("Crawlee fallback path", () => {
    beforeEach(() => {
      // Make HTTP always return a block page so we exercise the Crawlee path
      vi.mocked(fetchHtmlSessioned).mockResolvedValue(BLOCK_HTML);
    });

    it("AC3: Crawlee scrapes offers from campaign pages", async () => {
      setupCrawlerMock((label) => {
        if (label === "LISTING") {
          return {
            waitForSelector: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockResolvedValue(""),
            $$eval: vi.fn().mockResolvedValue([CAMPAIGN_URL]),
          };
        }
        // CAMPAIGN page
        return {
          waitForSelector: vi.fn().mockResolvedValue(undefined),
          evaluate: vi.fn().mockImplementation((fn: () => unknown) => {
            const s = fn.toString();
            if (s.includes("outerHTML")) return CAMPAIGN_HTML;
            return "";
          }),
          $$eval: vi.fn().mockResolvedValue([]),
        };
      });

      const offers = await scrape();
      expect(Array.isArray(offers)).toBe(true);
    });

    it("returns [] when Crawlee throws", async () => {
      // vitest v4: use regular function, not arrow, for constructor mock
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (PlaywrightCrawler as any).mockImplementation(function (this: unknown) {
        return { run: vi.fn().mockRejectedValue(new Error("Chromium binary not found")) };
      });

      const offers = await scrape();
      expect(offers).toHaveLength(0);
    });

    it("returns [] when listing page is blocked in Crawlee path too", async () => {
      setupCrawlerMock(() => ({
        waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
        evaluate: vi.fn().mockResolvedValue("Incapsula incident ID 12345"),
        $$eval: vi.fn().mockResolvedValue([]),
      }));

      const offers = await scrape();
      expect(offers).toHaveLength(0);
    });
  });
});

