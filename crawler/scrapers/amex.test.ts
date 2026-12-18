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
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../utils/http", () => ({
  fetchHtmlSessioned: vi.fn(),
  sleep: vi.fn().mockResolvedValue(undefined),
}));

import { BankSchema } from "../../specs/data/offer.schema";
import { scrape } from "./amex";
import { fetchHtmlSessioned } from "../utils/http";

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

// ── Spec 101: full offer text from each card's detail page ──────────────────

describe("amex scraper — detail pages (spec 101)", () => {
  const RAJA_URL = "https://www.americanexpress.lk/en/offers/installment-offers/raja-jewellers";
  const INSTALLMENT_URL = "https://www.americanexpress.lk/en/offers/installment-offers";
  const SPECIAL_URL = "https://www.americanexpress.lk/en/offers/special-offers";

  // Listing card as rendered on 2026-12-15: the card text is just "...".
  const RAJA_CARD_HTML = `<html><body>
    <div class="col-sm-6 col-md-4 col-lg-2 alloffer-box">
      <a href="${RAJA_URL}" class="alloffer-box-inner">
        <div class="alloffer-image"><img src="https://www.americanexpress.lk/images/raja.jpg" />
          <div class="value-limit"><span>Up to 45% Savings</span></div>
        </div>
        <div class="alloffer-text">
          <div class="alloffer-heading">Raja Jewellers</div>
          <div class="offer-location"></div>
          ...
          <div>Valid till 31st December 2026</div>
        </div>
      </a>
    </div>
  </body></html>`;

  // Trimmed from the live detail page (2026-12-15), including the nested .ewa-rteLine divs.
  const RAJA_DETAIL_HTML = `<html><body>
    <div class="amex-tabs"><div class="tab-content" id="nav-tabContent">
      <div class="tab-pane fade show active" id="nav-home" role="tabpanel">
        <div class="row">
          <div class="col-md-4 offerdetail-img"><img src="https://www.americanexpress.lk/images/raja.jpg" /></div>
          <div class="col-md-6 offerdetail-text">
            <p>Enjoy up to 45% savings with Nations Trust Bank American Express Credit Cards</p>
<div class="ewa-rteLine">Up to 35% discount on color stone /workwear jewellery</div>
<div class="ewa-rteLine"> </div>
<div class="ewa-rteLine">Up to 45% discount on Diamond jewellery</div>
<div class="ewa-rteLine">
<div class="ewa-rteLine"> </div>
<div class="ewa-rteLine">Offer is not valid on discounted items and gold coins, gold bars and gold biscuits</div>
<div class="ewa-rteLine">Showrooms: Colombo, Negombo, Kandy, Kiribathgoda</div>
</div>
<p><span>Valid till 3rd to 6th and 28th to 31st December</span></p>
          </div>
        </div>
      </div>
      <div class="tab-pane fade" id="nav-profile" role="tabpanel">
        <div class="row"><div class="col-md-12 offerdetail-text">
          <div class="ewa-rteLine"><strong>General Terms &amp; Conditions</strong></div>
          <ol><li>Nations Trust Bank PLC reserve the right to withdraw this promotion.</li></ol>
        </div></div>
      </div>
    </div></div>
  </body></html>`;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchHtmlSessioned).mockReset();
  });

  function routeFetch(routes: Record<string, string | Error>) {
    vi.mocked(fetchHtmlSessioned).mockImplementation(async (url: string) => {
      const r = routes[url];
      if (r === undefined) return EMPTY_HTML;
      if (r instanceof Error) throw r;
      return r;
    });
  }

  it("uses the OFFER DETAILS tab as the description, without the T&Cs tab (AC5, AC6)", async () => {
    routeFetch({ [INSTALLMENT_URL]: RAJA_CARD_HTML, [RAJA_URL]: RAJA_DETAIL_HTML });

    const offers = await scrape();

    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ merchant: "Raja Jewellers", sourceUrl: RAJA_URL, category: "installments" });
    const description = offers[0]!.description!;
    expect(description.startsWith("Enjoy up to 45% savings with Nations Trust Bank American Express Credit Cards")).toBe(true);
    expect(description).toContain("Up to 45% discount on Diamond jewellery");
    expect(description).toContain("Offer is not valid on discounted items and gold coins, gold bars and gold biscuits");
    expect(description).toContain("Showrooms: Colombo, Negombo, Kandy, Kiribathgoda");
    expect(description).toContain("Valid till 3rd to 6th and 28th to 31st December");
    expect(description).not.toContain("General Terms");
    expect(offers[0]!.validUntil).toEqual(new Date(2026, 11, 31));
  });

  it("fetches a detail URL once even when the card is on several category pages (AC6)", async () => {
    routeFetch({ [INSTALLMENT_URL]: RAJA_CARD_HTML, [SPECIAL_URL]: RAJA_CARD_HTML, [RAJA_URL]: RAJA_DETAIL_HTML });

    const offers = await scrape();

    expect(offers).toHaveLength(1);
    const detailCalls = vi.mocked(fetchHtmlSessioned).mock.calls.filter(([url]) => url === RAJA_URL);
    expect(detailCalls).toHaveLength(1);
  });

  it("falls back to the card text when the detail page fails; a bare '...' is not used as conditions (AC5)", async () => {
    routeFetch({ [INSTALLMENT_URL]: RAJA_CARD_HTML, [RAJA_URL]: new Error("HTTP 500") });

    const offers = await scrape();

    expect(offers).toHaveLength(1);
    // Only the validity sentence remains once "..." is dropped → no extra conditions → no description.
    expect(offers[0]!.description).toBeUndefined();
  });

  it("falls back when the detail page is the AmEx error page", async () => {
    routeFetch({ [INSTALLMENT_URL]: RAJA_CARD_HTML, [RAJA_URL]: ERROR_HTML });

    const offers = await scrape();

    expect(offers).toHaveLength(1);
    expect(offers[0]!.description).toBeUndefined();
  });
});
