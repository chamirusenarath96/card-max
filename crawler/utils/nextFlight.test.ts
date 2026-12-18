/**
 * Next.js flight-payload helpers — unit tests
 * Spec: specs/features/091-dfcc-bank-scraper.md
 */
import { describe, it, expect } from "vitest";
import {
  decodeNextFlight,
  extractJsonObjectAt,
  findJsonObjects,
  parseFlightTextRows,
  resolveFlightText,
} from "./nextFlight";

const push = (s: string) => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`;

describe("decodeNextFlight", () => {
  it("concatenates and unescapes every [1, …] chunk in order", () => {
    const html = `<script>(self.__next_f=self.__next_f||[]).push([0])</script>${push('0:{"a":"x\\"')}${push('y"}\n')}`;
    expect(decodeNextFlight(html)).toBe('0:{"a":"x\\"y"}\n');
  });

  it("returns an empty string when the page has no flight payload", () => {
    expect(decodeNextFlight("<html><body>blocked</body></html>")).toBe("");
  });

  it("skips a malformed chunk and keeps the rest", () => {
    const html = `<script>self.__next_f.push([1,"bad\\u12"])</script>${push("ok")}`;
    expect(decodeNextFlight(html)).toBe("ok");
  });
});

describe("extractJsonObjectAt / findJsonObjects", () => {
  it("returns the balanced object, ignoring braces inside strings", () => {
    const text = 'x{"a":"}{","b":{"c":1}}tail';
    expect(extractJsonObjectAt(text, 1)).toBe('{"a":"}{","b":{"c":1}}');
  });

  it("returns undefined when start is not a { or the object never closes", () => {
    expect(extractJsonObjectAt("abc", 0)).toBeUndefined();
    expect(extractJsonObjectAt('{"a":1', 0)).toBeUndefined();
  });

  it("parses every object that starts with the prefix and skips invalid JSON", () => {
    const payload = '[{"id":1,"blockable_id":2,"type":"a"},{"id":3,"blockable_id":4,"type":"b"},{"id":5,"blockable_id":x}]';
    const found = findJsonObjects(payload, /\{"id":\d+,"blockable_id"/);
    expect(found).toEqual([
      { id: 1, blockable_id: 2, type: "a" },
      { id: 3, blockable_id: 4, type: "b" },
    ]);
  });
});

describe("parseFlightTextRows / resolveFlightText", () => {
  // Text rows have no terminator: row 26 starts right after row 25's content.
  // "À" is 2 UTF-8 bytes, "–" is 3 — the length prefix counts bytes, not chars.
  const t25 = "<p>À la carte</p>";
  const t26 = "<ol><li>A – B</li></ol>";
  const bytes = (s: string) => Buffer.byteLength(s, "utf8").toString(16);
  const payload = `0:{"x":1}\n:HL["/a.css"]\n25:T${bytes(t25)},${t25}26:T${bytes(t26)},${t26}6:{"content":{"en":"$25"}}\n`;

  it("indexes adjacent text rows using UTF-8 byte lengths", () => {
    const rows = parseFlightTextRows(payload);
    expect(rows.get("25")).toBe(t25);
    expect(rows.get("26")).toBe(t26);
  });

  it("resolves $<id> references and passes plain strings through", () => {
    expect(resolveFlightText(payload, "$26")).toBe(t26);
    expect(resolveFlightText(payload, "<p>inline</p>")).toBe("<p>inline</p>");
  });

  it("returns undefined for an unknown reference or a non-string", () => {
    expect(resolveFlightText(payload, "$99")).toBeUndefined();
    expect(resolveFlightText(payload, null)).toBeUndefined();
    expect(resolveFlightText(payload, 25)).toBeUndefined();
  });

  it("reuses a supplied row index", () => {
    const rows = new Map([["25", "cached"]]);
    expect(resolveFlightText(payload, "$25", rows)).toBe("cached");
  });
});
