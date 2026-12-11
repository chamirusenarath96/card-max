/**
 * truncateDescription — spec 083 AC5/AC6, extended by spec 090 AC2.
 */
import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import { truncateDescription, DESCRIPTION_MAX } from "./truncate";

const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ";

describe("truncateDescription", () => {
  it("returns input ≤ max unchanged, with no ellipsis", () => {
    const text = "Enjoy 15% off.\n\n• Valid on weekends\n• Visa only";
    expect(truncateDescription(text)).toBe(text);
    expect(truncateDescription("x".repeat(DESCRIPTION_MAX))).toBe("x".repeat(DESCRIPTION_MAX));
  });

  it("defaults to the schema max of 2000", () => {
    expect(DESCRIPTION_MAX).toBe(2000);
    const out = truncateDescription(WORDS.repeat(60));
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out.endsWith("…")).toBe(true);
  });

  it("cuts long multi-line text at the last line break before max", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `• Term number ${i} applies to all cardholders`);
    const text = lines.join("\n");
    const out = truncateDescription(text, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith("…")).toBe(true);
    const body = out.slice(0, -1);
    // Every kept line is a complete source line
    for (const line of body.split("\n")) expect(lines).toContain(line);
  });

  it("never leaves a dangling bullet or blank line before the ellipsis", () => {
    const text = `Intro paragraph about the offer.\n\n• ${"a".repeat(40)}\n• \n\n• ${"b".repeat(200)}`;
    const out = truncateDescription(text, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).not.toMatch(/•\s*…$/);
    expect(out).not.toMatch(/\n\s*…$/);
    expect(out.endsWith("…")).toBe(true);
  });

  it("falls back to the last sentence end for single-line text", () => {
    const text = `${"First sentence is here. ".repeat(5)}${"word ".repeat(50)}`;
    const out = truncateDescription(text, 150);
    expect(out.length).toBeLessThanOrEqual(150);
    expect(out).toMatch(/here\.…$/);
  });

  it("falls back to the last word boundary when there is no sentence end", () => {
    const out = truncateDescription(WORDS.repeat(5), 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith("…")).toBe(true);
    const lastWord = out.slice(0, -1).split(" ").pop()!;
    expect(WORDS.split(" ")).toContain(lastWord);
  });

  it("hard-cuts a single word longer than max", () => {
    const out = truncateDescription("https://example.com/" + "a".repeat(3000), 50);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns empty string for empty or whitespace input", () => {
    expect(truncateDescription("")).toBe("");
    expect(truncateDescription("   \n  ")).toBe("");
  });

  it("normalises \\r\\n to \\n", () => {
    expect(truncateDescription("a\r\nb")).toBe("a\nb");
  });
});

describe("scraper description caps (spec 083 AC6)", () => {
  it("no scraper caps description with substring(0, 300)", () => {
    const dir = path.resolve(__dirname, "../scrapers");
    const files = fs.readdirSync(dir).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = fs.readFileSync(path.join(dir, file), "utf-8");
      const offending = src
        .split("\n")
        .filter(line => /description/i.test(line) && /substring\(0,\s*300\)/.test(line));
      expect(offending, file).toEqual([]);
      expect(src, file).not.toMatch(/\{20,300\}/);
    }
  });
});
