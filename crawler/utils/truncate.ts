/**
 * Shared description truncation — spec 083 (AC5/AC6), extended by spec 090 (AC2).
 *
 * Every scraper builds `description` through this helper instead of an ad-hoc
 * `substring(0, 300)`. The schema (`specs/data/offer.schema.ts`) allows 2000 chars.
 */

export const DESCRIPTION_MAX = 2000;

const ELLIPSIS = "…";

/** Strip trailing whitespace, blank lines and dangling bullet prefixes from a cut. */
function tidyTail(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/\s+$/, "").replace(/(^|\n)•$/, "$1").replace(/[,;:\-–]$/, "");
  } while (out !== prev);
  return out;
}

/**
 * Truncate `text` to at most `max` characters.
 *
 * - Input that fits (after `\r\n` → `\n` normalisation and trimming) is returned unchanged, no `…`.
 * - Longer input is cut at the last line break, else the last sentence end (`. ! ?`), else the last
 *   word boundary, at or before `max - 1`, and `…` is appended. A single token longer than `max` is
 *   hard-cut as a last resort.
 * - The result never ends with a dangling `• ` bullet or a blank line before the `…`.
 */
export function truncateDescription(text: string, max: number = DESCRIPTION_MAX): string {
  const normalised = text.replace(/\r\n?/g, "\n").trim();
  if (normalised.length <= max) return normalised;

  const limit = max - ELLIPSIS.length; // room for the ellipsis
  const window = normalised.slice(0, limit + 1);
  // Prefer a cut that keeps at least a quarter of the budget, so we don't throw most text away.
  const minKeep = Math.floor(limit / 4);

  const candidates: number[] = [];

  // 1. Last line break
  const nl = window.lastIndexOf("\n");
  if (nl >= minKeep) candidates.push(nl);

  // 2. Last sentence end (punctuation followed by whitespace, or at the window edge)
  if (candidates.length === 0) {
    const sentenceRe = /[.!?](?=\s|$)/g;
    let m: RegExpExecArray | null;
    let lastSentence = -1;
    while ((m = sentenceRe.exec(window)) !== null) {
      if (m.index + 1 <= limit) lastSentence = m.index + 1;
    }
    if (lastSentence >= minKeep) candidates.push(lastSentence);
  }

  // 3. Last word boundary
  if (candidates.length === 0) {
    const ws = window.search(/\s\S*$/);
    if (ws > 0) candidates.push(ws);
  }

  const cut = candidates[0] ?? limit; // 4. hard cut
  let head = tidyTail(normalised.slice(0, Math.min(cut, limit)));
  if (!head) head = normalised.slice(0, limit);
  return `${head}${ELLIPSIS}`;
}
