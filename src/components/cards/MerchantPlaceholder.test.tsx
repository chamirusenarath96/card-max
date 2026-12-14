/**
 * MerchantPlaceholder — spec 086 (AC3–AC6)
 */
import { render, screen } from "@/test-utils";
import { describe, it, expect } from "vitest";
import {
  MerchantPlaceholder,
  merchantInitials,
  merchantColor,
  PLACEHOLDER_PALETTE,
  FALLBACK_PLACEHOLDER_COLOR,
} from "./MerchantPlaceholder";

const offer = (merchant: string, category = "dining") => ({
  merchant,
  category: category as "dining",
  bankDisplayName: "HNB",
});

describe("merchantInitials (AC3)", () => {
  it.each([
    ["Amaara Sky Hotel", "AS"],
    ["Keells", "KE"],
    ["The Kingsbury", "KI"],
    ["Pizza Hut (Pvt) Ltd", "PH"],
    ["7-Eleven", "7E"],
    ["  ", "?"],
    ["", "?"],
    ["!!!", "?"],
    ["\"Café\" Nuga", "CN"],
    ["The", "TH"],
  ])("%j → %s", (name, expected) => {
    expect(merchantInitials(name)).toBe(expected);
  });

  it("does not split surrogate pairs / combining marks for non-Latin names", () => {
    const sinhala = merchantInitials("කීල්ස් සුපර්");
    expect(sinhala).toBe("කීසු");
    const emoji = merchantInitials("𝒜bc Store");
    expect(Array.from(emoji)[0]).toBe("𝒜");
  });
});

describe("merchantColor (AC4)", () => {
  it("is deterministic across case and surrounding/internal whitespace", () => {
    const a = merchantColor("Pizza Hut");
    expect(merchantColor("  pizza   HUT ")).toBe(a);
    expect(merchantColor("PIZZA HUT")).toBe(a);
    expect(PLACEHOLDER_PALETTE).toContain(a);
  });

  it("empty name uses the fallback (other) hue", () => {
    expect(merchantColor("   ")).toBe(FALLBACK_PLACEHOLDER_COLOR);
  });

  it("palette has at least 12 hues", () => {
    expect(PLACEHOLDER_PALETTE.length).toBeGreaterThanOrEqual(12);
  });

  it("renders the same colour for the same merchant with different case/whitespace", () => {
    const { rerender } = render(<MerchantPlaceholder offer={offer("Keells Super")} />);
    const first = screen.getByTestId("merchant-placeholder").getAttribute("data-color");
    rerender(<MerchantPlaceholder offer={offer("  KEELLS   super ")} />);
    expect(screen.getByTestId("merchant-placeholder").getAttribute("data-color")).toBe(first);
    expect(screen.getByTestId("merchant-placeholder").style.backgroundColor).not.toBe("");
  });
});

describe("20-merchant fixture (AC5)", () => {
  const DINING_MERCHANTS = [
    "Amaara Sky Hotel",
    "The Kingsbury",
    "Pizza Hut",
    "Domino's Pizza",
    "KFC",
    "McDonald's",
    "Burger King",
    "Ministry of Crab",
    "Nihonbashi",
    "Cafe Kumbuk",
    "Barista",
    "Java Lounge",
    "Paradise Road The Gallery Café",
    "Shangri-La Colombo",
    "Cinnamon Grand",
    "Taj Samudra",
    "Galle Face Hotel",
    "Mount Lavinia Hotel",
    "Hilton Colombo",
    "Kingsbury Hotel",
    "Upali's by Nawaloka",
    "Raja Bojun",
  ];

  it("no two merchants share both initials and colour", () => {
    expect(new Set(DINING_MERCHANTS).size).toBeGreaterThanOrEqual(20);
    const pairs = DINING_MERCHANTS.map((m) => `${merchantInitials(m)}|${merchantColor(m)}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });
});

describe("MerchantPlaceholder component (AC6)", () => {
  it("renders data-testid, initials, merchant and bank name, and no img", () => {
    const { container } = render(<MerchantPlaceholder offer={offer("Amaara Sky Hotel")} />);
    expect(screen.getByTestId("merchant-placeholder")).toBeInTheDocument();
    expect(screen.getByTestId("merchant-placeholder-initials")).toHaveTextContent("AS");
    expect(screen.getByTestId("merchant-placeholder-badge").querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Amaara Sky Hotel")).toBeInTheDocument();
    expect(screen.getByText("HNB")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("falls back to the 'other' icon for an unknown category without crashing", () => {
    render(<MerchantPlaceholder offer={offer("", "not-a-category")} />);
    expect(screen.getByTestId("merchant-placeholder-initials")).toHaveTextContent("?");
    expect(screen.getByTestId("merchant-placeholder").getAttribute("data-color")).toBe(
      FALLBACK_PLACEHOLDER_COLOR
    );
  });
});
