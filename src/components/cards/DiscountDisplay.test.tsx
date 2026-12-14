import { render, screen } from "@/test-utils";
import { describe, it, expect } from "vitest";
import { DiscountDisplay, getDiscountColorClass } from "./DiscountDisplay";

describe("DiscountDisplay", () => {
  it('splits "45% OFF" into a large "45%" and a smaller "OFF"', () => {
    render(<DiscountDisplay label="45% OFF" />);
    const el = screen.getByTestId("offer-discount");
    expect(el).toHaveTextContent("45%OFF");
    expect(el.querySelector("span")).toHaveTextContent("45%");
  });

  it('renders a non-percentage label (e.g. "BUY 1 GET 1") in full, unsplit, in text-primary', () => {
    render(<DiscountDisplay label="BUY 1 GET 1" />);
    const el = screen.getByTestId("offer-discount");
    expect(el).toHaveTextContent("BUY 1 GET 1");
    expect(el.className).toMatch(/text-primary/);
    expect(el.querySelector("span")).toBeNull();
  });

  it.each([
    ["5% OFF", "text-muted-foreground"],
    ["14% OFF", "text-muted-foreground"],
    ["15% OFF", "text-sky-600"],
    ["25% CASHBACK", "text-sky-600"],
    ["30% OFF", "text-amber-600"],
    ["45% OFF", "text-amber-600"],
    ["50% OFF", "text-emerald-600"],
    ["90% CASHBACK", "text-emerald-600"],
  ])("colour-tiers the percentage span for %s", (label, expectedClass) => {
    render(<DiscountDisplay label={label} />);
    const numSpan = screen.getByTestId("offer-discount").querySelector("span")!;
    expect(numSpan.className).toMatch(new RegExp(expectedClass));
  });

  it("tiers a decimal percentage by its numeric value", () => {
    render(<DiscountDisplay label="12.5% OFF" />);
    const numSpan = screen.getByTestId("offer-discount").querySelector("span")!;
    expect(numSpan.className).toMatch(/text-muted-foreground/);
  });

  it.each(["sm", "md", "lg"] as const)("applies the %s size's number text-size class", (size) => {
    render(<DiscountDisplay label="20% OFF" size={size} />);
    const numSpan = screen.getByTestId("offer-discount").querySelector("span")!;
    const expected = { sm: "text-base", md: "text-xl", lg: "text-3xl" }[size];
    expect(numSpan.className).toMatch(new RegExp(expected));
  });
});

describe("getDiscountColorClass", () => {
  it("returns text-muted-foreground below 15", () => {
    expect(getDiscountColorClass(0)).toBe("text-muted-foreground");
    expect(getDiscountColorClass(14.9)).toBe("text-muted-foreground");
  });

  it("returns the sky tier starting at the 15 boundary (inclusive)", () => {
    expect(getDiscountColorClass(15)).toBe("text-sky-600 dark:text-sky-400");
    expect(getDiscountColorClass(29.9)).toBe("text-sky-600 dark:text-sky-400");
  });

  it("returns the amber tier starting at the 30 boundary (inclusive)", () => {
    expect(getDiscountColorClass(30)).toBe("text-amber-600 dark:text-amber-400");
    expect(getDiscountColorClass(49.9)).toBe("text-amber-600 dark:text-amber-400");
  });

  it("returns the emerald tier starting at the 50 boundary (inclusive)", () => {
    expect(getDiscountColorClass(50)).toBe("text-emerald-600 dark:text-emerald-400");
    expect(getDiscountColorClass(100)).toBe("text-emerald-600 dark:text-emerald-400");
  });
});
