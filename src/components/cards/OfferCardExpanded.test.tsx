/**
 * OfferCardExpanded — component tests
 * Spec: specs/features/090-offer-description-structure-and-long-text-layout.md (AC8, AC10)
 */
import { render, screen, fireEvent } from "@/test-utils";
import { describe, it, expect } from "vitest";
import { OfferCardExpanded } from "./OfferCardExpanded";
import type { Offer } from "../../../specs/data/offer.schema";

const BASE_OFFER: Offer = {
  _id: "64f1a2b3c4d5e6f7a8b9c0d1",
  bank: "hnb",
  bankDisplayName: "Hatton National Bank",
  title: "20% off at Kingsbury Hotel",
  merchant: "Kingsbury Hotel",
  offerType: "percentage",
  discountPercentage: 20,
  discountLabel: "20% off",
  category: "dining",
  isExpired: false,
  sourceUrl: "https://www.hnb.lk/promotions/1",
  scrapedAt: new Date("2026-01-01"),
  validFrom: new Date(2026, 0, 1),
  validUntil: new Date(2030, 11, 31),
};

const STRUCTURED =
  "Enjoy an exclusive 20% discount on the total bill at Kingsbury Hotel restaurants with your HNB Credit Card.\n\n" +
  "Terms & Conditions\n" +
  "• Offer valid from 1st January 2026 to 31st December 2026.\n" +
  "• Maximum discount of Rs. 10,000 per card per transaction.\n" +
  "• Prior reservation is required; mention the HNB offer when booking.";

// The component's DESC_LIMIT
const DESC_LIMIT = 200;

describe("OfferCardExpanded", () => {
  it("renders merchant and title", () => {
    render(<OfferCardExpanded offer={BASE_OFFER} />);
    expect(screen.getByTestId("offer-merchant")).toHaveTextContent("Kingsbury Hotel");
    expect(screen.getByTestId("offer-title")).toHaveTextContent("20% off at Kingsbury Hotel");
  });

  it("renders card shell, type badge, bank and category", () => {
    render(<OfferCardExpanded offer={BASE_OFFER} />);
    expect(screen.getByTestId("offer-card")).toBeInTheDocument();
    expect(screen.getByTestId("offer-type-badge")).toBeInTheDocument();
    expect(screen.getByTestId("offer-bank")).toHaveTextContent("Hatton National Bank");
    expect(screen.getByTestId("offer-category")).toBeInTheDocument();
  });

  it("shows validity period and an expiry badge for an offer ending soon", () => {
    const soon = new Date();
    soon.setDate(soon.getDate() + 3);
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, validFrom: new Date(2026, 0, 1), validUntil: soon }} />);
    expect(screen.getByTestId("offer-expiry")).toBeInTheDocument();
    expect(screen.getByTestId("offer-expiry-badge")).toBeInTheDocument();
  });

  it("renders no description block when the offer has none", () => {
    render(<OfferCardExpanded offer={BASE_OFFER} />);
    expect(screen.queryByTestId("offer-description")).not.toBeInTheDocument();
    expect(screen.queryByTestId("desc-toggle")).not.toBeInTheDocument();
  });

  it("uses whitespace-pre-line + break-words on the description (AC8)", () => {
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description: STRUCTURED }} />);
    const el = screen.getByTestId("offer-description");
    expect(el).toHaveClass("whitespace-pre-line");
    expect(el).toHaveClass("break-words");
  });

  it("collapsed preview has no line breaks and is ≤ DESC_LIMIT chars + … (AC8)", () => {
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description: STRUCTURED }} />);
    const text = screen.getByTestId("offer-description").textContent!;
    expect(text).not.toContain("\n");
    expect(text.endsWith("…")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(DESC_LIMIT + 1);
    expect(screen.getByTestId("desc-toggle")).toHaveTextContent("Show more");
  });

  it("desc-toggle expands to the full structured text and collapses back (AC8)", () => {
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description: STRUCTURED }} />);
    const toggle = screen.getByTestId("desc-toggle");

    fireEvent.click(toggle);
    expect(screen.getByTestId("offer-description").textContent).toBe(STRUCTURED);
    expect(toggle).toHaveTextContent("Show less");

    fireEvent.click(toggle);
    const collapsed = screen.getByTestId("offer-description").textContent!;
    expect(collapsed).not.toContain("\n");
    expect(collapsed.endsWith("…")).toBe(true);
    expect(toggle).toHaveTextContent("Show more");
  });

  it("normalises \\r\\n in stored descriptions", () => {
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description: "Line one\r\nLine two" }} />);
    expect(screen.getByTestId("offer-description").textContent).toBe("Line one\nLine two");
  });

  it("shows a short single-line description unchanged with no toggle (AC10)", () => {
    const description = "Valid on all purchases above Rs. 2,000.";
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description }} />);
    expect(screen.getByTestId("offer-description").textContent).toBe(description);
    expect(screen.queryByTestId("desc-toggle")).not.toBeInTheDocument();
  });

  it("long single-line description keeps the same preview as before (AC10)", () => {
    const description = "word ".repeat(80).trim();
    render(<OfferCardExpanded offer={{ ...BASE_OFFER, description }} />);
    expect(screen.getByTestId("offer-description").textContent).toBe(
      `${description.slice(0, DESC_LIMIT)}…`,
    );
  });
});
