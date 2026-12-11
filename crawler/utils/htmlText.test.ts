/**
 * Spec 090 AC1 — structure-preserving HTML → text.
 * Block rule: paragraphs separated by "\n\n", bullets / <br> / table rows by "\n".
 */
import { describe, it, expect } from "vitest";
import { htmlToStructuredText, decodeEntities } from "./htmlText";

describe("htmlToStructuredText", () => {
  it("separates paragraphs with a blank line", () => {
    expect(htmlToStructuredText("<p>a</p><p>b</p>")).toBe("a\n\nb");
  });

  it("turns list items into bullet lines", () => {
    expect(htmlToStructuredText("<ul><li>x</li><li>y</li></ul>")).toBe("• x\n• y");
  });

  it("flattens nested lists without indentation", () => {
    expect(htmlToStructuredText("<ul><li>x<ul><li>x1</li><li>x2</li></ul></li><li>y</li></ul>")).toBe(
      "• x\n• x1\n• x2\n• y",
    );
  });

  it("keeps the bullet when <li> wraps a <p>", () => {
    expect(htmlToStructuredText("<ul><li><p>first</p></li><li><p>second</p></li></ul>")).toBe(
      "• first\n• second",
    );
  });

  it("puts a blank line between a paragraph and a following list", () => {
    expect(htmlToStructuredText("<p>Terms:</p><ul><li>one</li><li>two</li></ul><p>End.</p>")).toBe(
      "Terms:\n\n• one\n• two\n\nEnd.",
    );
  });

  it("turns <br> into line breaks and splits <br>-only text", () => {
    expect(htmlToStructuredText("line one<br>line two<br/>line three")).toBe("line one\nline two\nline three");
  });

  it("turns headings and divs into paragraph breaks", () => {
    expect(htmlToStructuredText("<h3>Title</h3><div>Body</div>")).toBe("Title\n\nBody");
  });

  it("collapses repeated blank lines and inline whitespace", () => {
    expect(htmlToStructuredText("<p>a   \n  b</p><p></p><p> </p><br><br><p>c</p>")).toBe("a b\n\nc");
  });

  it("trims leading/trailing blank lines", () => {
    expect(htmlToStructuredText("<br><br><p>  hello  </p><br>")).toBe("hello");
  });

  it("decodes &nbsp; &amp; &#39; &#8217; and friends", () => {
    expect(htmlToStructuredText("<p>Food&nbsp;&amp;&nbsp;Beverage&#39;s &#8217;x&#8217; &lt;5&gt; &quot;q&quot; &#x41;</p>")).toBe(
      "Food & Beverage's ’x’ <5> \"q\" A",
    );
  });

  it("drops <script> and <style> content", () => {
    expect(htmlToStructuredText("<style>.a{color:red}</style><p>keep</p><script>alert(1)</script>")).toBe("keep");
  });

  it("returns empty string for empty, null and tag-only input", () => {
    expect(htmlToStructuredText("")).toBe("");
    expect(htmlToStructuredText(null)).toBe("");
    expect(htmlToStructuredText(undefined)).toBe("");
    expect(htmlToStructuredText("<p></p><div><br></div><ul><li></li></ul>")).toBe("");
  });

  it("renders table rows as lines with cells joined by an en dash", () => {
    const html = "<table><tr><td>Card</td><td>Visa</td></tr><tr><th>Min spend</th><td>Rs. 5,000</td></tr></table>";
    const out = htmlToStructuredText(html);
    expect(out).toBe("Card – Visa\nMin spend – Rs. 5,000");
    expect(out).not.toMatch(/<[^>]+>/);
  });

  it("normalises \\r\\n source newlines to whitespace", () => {
    expect(htmlToStructuredText("<p>a\r\nb</p>")).toBe("a b");
  });
});

describe("decodeEntities", () => {
  it("leaves unknown named entities untouched", () => {
    expect(decodeEntities("&foo; &amp;")).toBe("&foo; &");
  });
});
