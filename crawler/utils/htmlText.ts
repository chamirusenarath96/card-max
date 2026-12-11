/**
 * Structure-preserving HTML → plain text for offer descriptions — spec 090.
 *
 * Block rule (used consistently by helper, tests and UI):
 *   - paragraphs / divs / headings are separated by a blank line (`\n\n`);
 *   - `<br>`, list items and table rows are separated by a single `\n`;
 *   - each `<li>` becomes `• item` (nested lists are flattened);
 *   - table cells in a row are joined with ` – `.
 * The UI renders the result with Tailwind `whitespace-pre-line`.
 */

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  bull: "•",
};

/** Decode the HTML entities bank sources use (named, decimal and hex numeric). */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return "";
      const ch = String.fromCodePoint(n);
      return ch === " " ? " " : ch;
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named ?? whole;
  });
}

// Private-use markers so block structure survives inline-whitespace collapsing.
const PARA = "";
const LINE = "";

export function htmlToStructuredText(html: string | null | undefined): string {
  if (!html) return "";

  let s = html.replace(/\r\n?/g, "\n");

  // Drop non-content elements and comments entirely
  s = s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

  // Source newlines inside HTML are just whitespace
  s = s.replace(/\n/g, " ");

  // List items → own line with a bullet
  s = s.replace(/<li\b[^>]*>/gi, `${LINE}• `).replace(/<\/li\s*>/gi, LINE);
  // Table cells / rows
  s = s.replace(/<\/t[dh]\s*>\s*(?=<t[dh]\b)/gi, " – ");
  s = s.replace(/<\/?tr\b[^>]*>/gi, LINE);
  // Line breaks
  s = s.replace(/<br\s*\/?>/gi, LINE);
  // Block elements → paragraph separation
  s = s.replace(
    /<\/?(p|div|h[1-6]|ul|ol|table|thead|tbody|tfoot|section|article|header|footer|blockquote|dl|dt|dd)\b[^>]*>/gi,
    PARA,
  );

  // Remaining tags are inline → whitespace
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);

  // Collapse inline whitespace (NBSP included) but keep our markers
  s = s.replace(/[ \t\f\v ]+/g, " ");

  const lines: string[] = [];
  // Split on markers; PARA yields a blank-line separator, LINE a single break
  const tokens = s.split(new RegExp(`(${PARA}|${LINE})`));
  let pendingBreak: "" | "line" | "para" = "";
  let pendingBullet = false; // `<li><p>x</p></li>` — bullet and text land in different tokens
  for (const tok of tokens) {
    if (tok === PARA) {
      pendingBreak = "para";
      continue;
    }
    if (tok === LINE) {
      if (pendingBreak !== "para") pendingBreak = "line";
      continue;
    }
    let line = tok.trim();
    if (line === "•") {
      pendingBullet = true;
      continue;
    }
    if (!line) continue;
    if (pendingBullet && !line.startsWith("• ")) line = `• ${line}`;
    pendingBullet = false;
    if (lines.length > 0) {
      const prevIsBullet = lines[lines.length - 1]!.startsWith("• ");
      const isBullet = line.startsWith("• ");
      // Consecutive bullets stay tight even across list boundaries
      if (pendingBreak === "para" && !(prevIsBullet && isBullet)) lines.push("");
    }
    lines.push(line);
    pendingBreak = "";
  }

  return lines.join("\n");
}
