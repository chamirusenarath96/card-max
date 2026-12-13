import { render, screen } from "@/test-utils";
import { describe, it, expect } from "vitest";
import { OfferDetailView } from "./OfferDetailView";
import type { Offer } from "../../../specs/data/offer.schema";

const BASE_OFFER: Offer = {
  _id: "64f1a2b3c4d5e6f7a8b9c0d1",
  bank: "commercial_bank",
  bankDisplayName: "Commercial Bank",
  title: "Enjoy 15% off at Keells",
  description: "Valid on all purchases above Rs. 2,000.",
  merchant: "Keells Super",
  offerType: "percentage",
  discountPercentage: 15,
  discountLabel: "15% off",
  category: "groceries",
  isExpired: false,
  sourceUrl: "https://www.combank.lk/rewards-promotions/keells",
  scrapedAt: new Date("2026-01-01"),
  // Constructed from local components (not an ISO string) so the rendered
  // date text is stable regardless of the test runner's timezone.
  validFrom: new Date(2026, 0, 1),
  validUntil: new Date(2026, 11, 31),
};

const SIMILAR_OFFER: Offer = {
  _id: "64f1a2b3c4d5e6f7a8b9c0d2",
  bank: "hnb",
  bankDisplayName: "Hatton National Bank",
  title: "10% off at Cargills",
  merchant: "Cargills",
  offerType: "percentage",
  discountPercentage: 10,
  discountLabel: "10% off",
  category: "groceries",
  isExpired: false,
  sourceUrl: "https://www.hnb.lk/offers/cargills",
  scrapedAt: new Date("2026-01-01"),
  validFrom: new Date(2026, 0, 1),
  validUntil: new Date(2026, 11, 31),
};

describe("OfferDetailView", () => {
  // AC1: renders merchant, discount, validity, category, bank

  it("renders the merchant name", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-merchant")).toHaveTextContent("Keells Super");
  });

  it("renders the discount/offer-type badge", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-badge")).toHaveTextContent("15% OFF");
  });

  it("renders the validity period", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-validity")).toHaveTextContent("31 Dec 2026");
  });

  it("renders the category badge", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-category")).toHaveTextContent("Groceries");
  });

  it("renders the bank badge", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-bank")).toHaveTextContent("Commercial Bank");
  });

  it("renders the description when present", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-description")).toHaveTextContent(
      "Valid on all purchases above Rs. 2,000.",
    );
  });

  // Edge case: no description → section hidden (matches spec 005)

  it("hides the description section when the offer has no description", () => {
    const { description, ...rest } = BASE_OFFER;
    void description;
    render(<OfferDetailView offer={rest as Offer} similarOffers={[]} />);
    expect(screen.queryByTestId("offer-detail-description")).not.toBeInTheDocument();
  });

  // Spec 084 AC21: inferred validUntil → "Ongoing" (replaces "No expiry date")

  it("shows 'Ongoing' when validUntil is inferred, keeping a real start date", () => {
    const offer = { ...BASE_OFFER, validUntilInferred: true };
    render(<OfferDetailView offer={offer} similarOffers={[]} />);
    const validity = screen.getByTestId("offer-detail-validity");
    expect(validity).toHaveTextContent("From 1 Jan 2026 · Ongoing");
    expect(validity).not.toHaveTextContent("31 Dec");
  });

  it("shows only 'Ongoing' when both dates are inferred", () => {
    const offer = { ...BASE_OFFER, validFromInferred: true, validUntilInferred: true };
    render(<OfferDetailView offer={offer} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-validity")).toHaveTextContent(/^Ongoing$/);
  });

  it("omits an inferred start date", () => {
    const offer = { ...BASE_OFFER, validFromInferred: true };
    render(<OfferDetailView offer={offer} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-validity")).toHaveTextContent("Until 31 Dec 2026");
  });

  // Spec 084 AC20: weekday rule

  it("renders offer-detail-weekday-rule when applicableWeekdays is set", () => {
    render(<OfferDetailView offer={{ ...BASE_OFFER, applicableWeekdays: [2] }} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-weekday-rule")).toHaveTextContent("Every Tuesday");
  });

  it("renders no weekday rule without applicableWeekdays", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.queryByTestId("offer-detail-weekday-rule")).not.toBeInTheDocument();
  });

  // AC3: View Original Offer link

  it("View Original Offer links to sourceUrl, opens in a new tab, with rel=noopener noreferrer", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    const link = screen.getByTestId("offer-detail-source-link");
    expect(link).toHaveAttribute("href", BASE_OFFER.sourceUrl);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  // AC4: back link

  it("'Back to search' link navigates to /", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-back-link")).toHaveAttribute("href", "/");
  });

  // AC10: similar offers section hidden when empty

  it("hides the Similar Offers section when there are no similar offers", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.queryByTestId("similar-offers-section")).not.toBeInTheDocument();
  });

  it("shows the Similar Offers section with offer cards when similar offers exist", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[SIMILAR_OFFER]} />);
    expect(screen.getByTestId("similar-offers-section")).toBeInTheDocument();
    expect(screen.getByText("Cargills")).toBeInTheDocument();
  });
});

// ── Spec 090 AC7 / AC10: structured descriptions ─────────────────────────────
describe("OfferDetailView — structured description (spec 090)", () => {
  it("renders stored line breaks with whitespace-pre-line + break-words (AC7)", () => {
    const description = "Enjoy 20% off.\n\nTerms & Conditions\n• Prior reservation required\n• Not valid on poya days";
    render(<OfferDetailView offer={{ ...BASE_OFFER, description }} similarOffers={[]} />);

    const el = screen.getByTestId("offer-detail-description");
    expect(el).toHaveClass("whitespace-pre-line");
    expect(el).toHaveClass("break-words");
    // Text node preserves the newlines; whitespace-pre-line turns them into visual lines
    expect(el.textContent).toBe(description);
  });

  it("renders an existing single-line description unchanged (AC10)", () => {
    render(<OfferDetailView offer={BASE_OFFER} similarOffers={[]} />);
    expect(screen.getByTestId("offer-detail-description").textContent).toBe(
      "Valid on all purchases above Rs. 2,000.",
    );
  });
});
