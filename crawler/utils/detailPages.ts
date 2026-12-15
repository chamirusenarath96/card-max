/**
 * Fetch offer detail pages after a listing has been parsed — spec 101.
 *
 * Bounded concurrency, a per-page timeout and an early stop once the site
 * keeps failing (e.g. it started blocking us), so a bad day costs seconds,
 * not the crawl. Failures are never thrown: the caller keeps its card-only
 * offer for any URL missing from the result.
 *
 * Callers pass a direct fetcher only — detail pages must never go through a
 * paid proxy provider (spec 101 AC3).
 */
import { sleep } from "./http";

export interface DetailFetchOptions {
  /** Log prefix, e.g. "ntb". */
  label: string;
  /** Requests in flight at once. */
  concurrency?: number;
  /** Per-page timeout. */
  timeoutMs?: number;
  /** Pause before each request (politeness). */
  delayMs?: number;
  /** Stop fetching after this many failures in a row. */
  maxConsecutiveFailures?: number;
  /** Return false for pages that loaded but are unusable (block/error pages). */
  isValid?: (html: string) => boolean;
}

export const DETAIL_DEFAULTS = {
  concurrency: 4,
  timeoutMs: 15_000,
  delayMs: 250,
  maxConsecutiveFailures: 10,
} as const;

function withTimeout<T>(promise: Promise<T>, ms: number, url: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms fetching ${url}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Returns url → html for every page that was fetched and passed `isValid`. */
export async function fetchDetailPages(
  urls: string[],
  fetcher: (url: string) => Promise<string>,
  options: DetailFetchOptions,
): Promise<Map<string, string>> {
  const concurrency = Math.max(1, options.concurrency ?? DETAIL_DEFAULTS.concurrency);
  const timeoutMs = options.timeoutMs ?? DETAIL_DEFAULTS.timeoutMs;
  const delayMs = options.delayMs ?? DETAIL_DEFAULTS.delayMs;
  const maxFailures = options.maxConsecutiveFailures ?? DETAIL_DEFAULTS.maxConsecutiveFailures;
  const isValid = options.isValid ?? (() => true);

  const unique = [...new Set(urls)];
  const pages = new Map<string, string>();
  let next = 0;
  let failures = 0;
  let consecutiveFailures = 0;
  let stopped = false;

  async function worker(): Promise<void> {
    while (!stopped && next < unique.length) {
      const url = unique[next++]!;
      if (delayMs > 0) await sleep(delayMs);
      if (stopped) return;
      try {
        const html = await withTimeout(fetcher(url), timeoutMs, url);
        if (!isValid(html)) throw new Error("unusable page (block/error page)");
        pages.set(url, html);
        consecutiveFailures = 0;
      } catch (err) {
        failures++;
        consecutiveFailures++;
        if (failures <= 3) {
          console.warn(`[${options.label}] Detail page failed: ${url}: ${(err as Error).message}`);
        }
        if (consecutiveFailures >= maxFailures && !stopped) {
          stopped = true;
          console.warn(
            `[${options.label}] ${consecutiveFailures} detail pages failed in a row — skipping the remaining ${unique.length - next}`,
          );
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  console.log(`[${options.label}] Detail pages: ${pages.size}/${unique.length} fetched, ${failures} failed`);
  return pages;
}
