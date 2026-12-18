/**
 * Helpers for reading the React Server Components ("flight") payload that
 * Next.js App Router pages embed in their HTML as
 * `<script>self.__next_f.push([1,"…"])</script>` chunks.
 *
 * Some bank sites (DFCC, spec 091) render offer cards from CMS JSON that is
 * only present in this payload in a clean, structured form, so scrapers decode
 * it instead of scraping the rendered markup.
 *
 * Spec: specs/features/091-dfcc-bank-scraper.md
 */

const PUSH_RE = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;

/**
 * Concatenate and decode every `self.__next_f.push([1,"…"])` string chunk in
 * `html`. Returns "" when the page has no flight payload (e.g. a block page).
 * A chunk that is not a valid JS string literal is skipped.
 */
export function decodeNextFlight(html: string): string {
  let out = "";
  for (const m of html.matchAll(PUSH_RE)) {
    try {
      out += JSON.parse(m[1]!) as string;
    } catch {
      // malformed chunk — skip it, keep the rest
    }
  }
  return out;
}

/**
 * Return the balanced JSON object that starts at `start` (which must point at
 * a `{`), respecting string literals and escapes. `undefined` if unbalanced.
 */
export function extractJsonObjectAt(text: string, start: number): string | undefined {
  if (text[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Parse every JSON object in `payload` that begins with `prefix` (e.g.
 * `{"id":`). Objects that fail to parse are skipped.
 */
export function findJsonObjects(payload: string, prefixRe: RegExp): unknown[] {
  const flags = prefixRe.flags.includes("g") ? prefixRe.flags : `${prefixRe.flags}g`;
  const re = new RegExp(prefixRe.source, flags);
  const out: unknown[] = [];
  for (const m of payload.matchAll(re)) {
    const raw = extractJsonObjectAt(payload, m.index!);
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      // not valid JSON — skip
    }
  }
  return out;
}

/** UTF-8 byte length of the code point starting at `s[i]`, and its UTF-16 width. */
function codePointBytes(s: string, i: number): { bytes: number; width: number } {
  const cp = s.codePointAt(i)!;
  if (cp < 0x80) return { bytes: 1, width: 1 };
  if (cp < 0x800) return { bytes: 2, width: 1 };
  if (cp < 0x10000) return { bytes: 3, width: 1 };
  return { bytes: 4, width: 2 };
}

/**
 * Index the payload's text rows. Rows are `<hex id>:<data>`; ordinary rows end
 * at a newline, but a text row is `<id>:T<hex byte length>,<content>` with no
 * terminator — the next row starts straight after `content`, whose length is
 * counted in UTF-8 bytes. Unparseable input is skipped up to the next newline.
 */
export function parseFlightTextRows(payload: string): Map<string, string> {
  const rows = new Map<string, string>();
  const header = /([0-9a-f]+):(T([0-9a-f]+),)?/iy;
  let i = 0;
  while (i < payload.length) {
    header.lastIndex = i;
    const m = header.exec(payload);
    if (m && m[2]) {
      let pos = i + m[0].length;
      let remaining = parseInt(m[3]!, 16);
      const start = pos;
      while (remaining > 0 && pos < payload.length) {
        const { bytes, width } = codePointBytes(payload, pos);
        remaining -= bytes;
        pos += width;
      }
      rows.set(m[1]!.toLowerCase(), payload.slice(start, pos));
      i = pos;
      continue;
    }
    const nl = payload.indexOf("\n", i);
    if (nl === -1) break;
    i = nl + 1;
  }
  return rows;
}

/**
 * Resolve a flight text-row reference such as `"$25"` to its content. Returns
 * `undefined` for a non-string or an unresolvable reference, and the value
 * itself when it is a plain string. Pass `rows` to reuse an index.
 */
export function resolveFlightText(
  payload: string,
  value: unknown,
  rows?: Map<string, string>,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const ref = /^\$([0-9a-f]+)$/i.exec(value);
  if (!ref) return value;
  return (rows ?? parseFlightTextRows(payload)).get(ref[1]!.toLowerCase());
}
