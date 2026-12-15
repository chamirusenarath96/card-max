/**
 * innerHtmlOfDiv — unit tests
 * Spec: specs/features/101-ntb-amex-offer-detail-pages.md (AC1, AC5)
 */
import { describe, it, expect } from "vitest";
import { innerHtmlOfDiv } from "./htmlBlock";

describe("innerHtmlOfDiv", () => {
  it("returns the inner HTML of the matching div", () => {
    const html = `<div class="a"><div class="description-block"><p>One</p><p>Two</p></div></div>`;
    expect(innerHtmlOfDiv(html, /<div class="description-block">/)).toBe("<p>One</p><p>Two</p>");
  });

  it("keeps nested divs and stops at the matching close tag", () => {
    const html =
      `<div class="offerdetail-text"><p>A</p><div class="x"><div>B</div></div><p>C</p></div>` +
      `<div class="next">not included</div>`;
    expect(innerHtmlOfDiv(html, /<div class="offerdetail-text">/)).toBe(
      `<p>A</p><div class="x"><div>B</div></div><p>C</p>`,
    );
  });

  it("starts searching from fromIndex", () => {
    const html = `<div class="t">first</div><span id="mark"></span><div class="t">second</div>`;
    expect(innerHtmlOfDiv(html, /<div class="t">/, html.indexOf("mark"))).toBe("second");
  });

  it("returns undefined when no div matches", () => {
    expect(innerHtmlOfDiv("<div>x</div>", /<div class="missing">/)).toBeUndefined();
  });

  it("returns the rest of the document for an unclosed div", () => {
    expect(innerHtmlOfDiv(`<div class="t"><p>open`, /<div class="t">/)).toBe("<p>open");
  });

  it("works with a global regex without leaking lastIndex between calls", () => {
    const openTag = /<div class="t">/g;
    const html = `<div class="t">x</div>`;
    expect(innerHtmlOfDiv(html, openTag)).toBe("x");
    expect(innerHtmlOfDiv(html, openTag)).toBe("x");
  });
});
