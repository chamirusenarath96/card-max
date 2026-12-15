/**
 * Balanced `<div>` extraction for scraping detail pages — spec 101.
 *
 * Regex alone cannot find the end of a `<div>` whose content has nested
 * `<div>`s (Amex `.offerdetail-text` nests `.ewa-rteLine` blocks), so this
 * walks open/close tags and returns everything between the matching pair.
 */

const DIV_TAG = /<div\b[^>]*>|<\/div\s*>/gi;

/**
 * Inner HTML of the first `<div>` whose opening tag matches `openTag`,
 * searching from `fromIndex`. Returns undefined when no such div exists.
 * An unclosed div yields everything up to the end of the document.
 */
export function innerHtmlOfDiv(html: string, openTag: RegExp, fromIndex = 0): string | undefined {
  const flags = openTag.flags.includes("g") ? openTag.flags : `${openTag.flags}g`;
  const finder = new RegExp(openTag.source, flags);
  finder.lastIndex = fromIndex;
  const open = finder.exec(html);
  if (!open) return undefined;

  const contentStart = open.index + open[0].length;
  DIV_TAG.lastIndex = contentStart;
  let depth = 1;
  let tag: RegExpExecArray | null;
  while ((tag = DIV_TAG.exec(html)) !== null) {
    depth += tag[0][1] === "/" ? -1 : 1;
    if (depth === 0) return html.slice(contentStart, tag.index);
  }
  return html.slice(contentStart);
}
