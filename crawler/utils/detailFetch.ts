/**
 * Shared detail-page fetcher for bank scrapers.
 * Spec: specs/features/083-full-offer-details.md (AC1–AC4)
 *
 * Fetches each offer's own page with bounded concurrency and a polite
 * per-request delay. A page is fetched directly first and goes to the
 * configured proxy providers (in `orderedProvidersForBank` order) only when
 * the direct fetch throws or returns a block page (`isBlocked`). It never
 * rejects: a failed, blocked or unparseable page yields `value: null` so the
 * caller keeps its listing-only data.
 *
 * Per-bank counts are kept in a module-level map so `crawler/run.ts` can
 * read them after `scrape()` returns, without changing the scraper signature.
 */
import { fetchHtml, pLimit, sleep } from "./http";
import { getConfiguredProviders, getBankProviderMap, orderedProvidersForBank } from "./proxyProviders/registry";

export const DEFAULT_DETAIL_CONCURRENCY = 3;
export const DEFAULT_DETAIL_DELAY_MS = 800;
export const DEFAULT_DETAIL_MAX_PAGES = 200;
export const SKIPPED_MAX_PAGES_ERROR = "skipped: maxPages";

export interface DetailFetchOptions<T> {
  /** OfferInput["bank"], used for proxy provider ordering, stats and logs. */
  bank: string;
  /** Max requests in flight at once. Default 3. */
  concurrency?: number;
  /** Sleep before each request. Default 800 ms. */
  delayMs?: number;
  /** Per-bank cap per call. Default `DETAIL_FETCH_MAX_PAGES` env var, else 200. */
  maxPages?: number;
  /** Direct fetch. Default: `(u) => fetchHtml(u, 0)` (the helper does its own delay). */
  directFetch?: (url: string) => Promise<string>;
  /** Treat a 200-status block page as a failure, so the next fetcher is tried. */
  isBlocked?: (html: string) => boolean;
  /** Skip the direct fetch and go straight to the proxy providers. */
  skipDirect?: boolean;
  /** Turn a page into a value. `null` (or a throw) means "nothing usable". */
  parse: (html: string, url: string) => T | null;
}

export interface DetailFetchResult<T> {
  url: string;
  value: T | null;
  error?: string;
  viaProxy: boolean;
}

export interface DetailFetchStats {
  attempted: number;
  succeeded: number;
  failed: number;
  viaProxy: number;
}

const statsByBank = new Map<string, DetailFetchStats>();

/** Counts for `bank` since the last reset, or `undefined` if it fetched no detail pages. */
export function getDetailFetchStats(bank: string): DetailFetchStats | undefined {
  const stats = statsByBank.get(bank);
  return stats ? { ...stats } : undefined;
}

/** Clears all per-bank counts (tests, or a fresh run in the same process). */
export function resetDetailFetchStats(): void {
  statsByBank.clear();
}

function recordStats(bank: string, delta: DetailFetchStats): void {
  const current = statsByBank.get(bank) ?? { attempted: 0, succeeded: 0, failed: 0, viaProxy: 0 };
  statsByBank.set(bank, {
    attempted: current.attempted + delta.attempted,
    succeeded: current.succeeded + delta.succeeded,
    failed: current.failed + delta.failed,
    viaProxy: current.viaProxy + delta.viaProxy,
  });
}

/** `DETAIL_FETCH_MAX_PAGES` when it is a non-negative integer, else the default. */
export function resolveMaxPages(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DETAIL_FETCH_MAX_PAGES;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DETAIL_MAX_PAGES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DETAIL_MAX_PAGES;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface FetchedPage {
  html: string;
  viaProxy: boolean;
}

async function fetchOne<T>(url: string, opts: DetailFetchOptions<T>): Promise<FetchedPage> {
  const { bank, isBlocked, skipDirect } = opts;
  const directFetch = opts.directFetch ?? ((u: string) => fetchHtml(u, 0));
  let lastError = "no fetch attempted";

  if (!skipDirect) {
    try {
      const html = await directFetch(url);
      if (!isBlocked?.(html)) return { html, viaProxy: false };
      lastError = "direct fetch returned a block page";
    } catch (err) {
      lastError = `direct fetch failed: ${errorMessage(err)}`;
    }
  }

  const providers = orderedProvidersForBank(bank, getConfiguredProviders(), getBankProviderMap());
  if (providers.length === 0) {
    throw new Error(`${lastError}; no proxy provider is configured for ${bank}`);
  }

  for (const provider of providers) {
    try {
      const html = await provider.fetchHtml(url, bank);
      if (!isBlocked?.(html)) return { html, viaProxy: true };
      lastError = `${provider.name} returned a block page`;
    } catch (err) {
      lastError = `${provider.name} failed: ${errorMessage(err)}`;
    }
  }
  throw new Error(lastError);
}

/**
 * Fetch and parse each URL's detail page. Never rejects. Results come back
 * in input order; duplicate URLs are fetched once and share one result;
 * unique URLs past `maxPages` are not fetched (`error: "skipped: maxPages"`).
 */
export async function fetchDetailPages<T>(
  urls: string[],
  opts: DetailFetchOptions<T>
): Promise<DetailFetchResult<T>[]> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_DETAIL_CONCURRENCY);
  const delayMs = opts.delayMs ?? DEFAULT_DETAIL_DELAY_MS;
  const maxPages = opts.maxPages ?? resolveMaxPages();

  const unique = [...new Set(urls)];
  const toFetch = unique.slice(0, maxPages);
  const skipped = unique.slice(maxPages);
  const byUrl = new Map<string, DetailFetchResult<T>>();

  for (const url of skipped) {
    byUrl.set(url, { url, value: null, error: SKIPPED_MAX_PAGES_ERROR, viaProxy: false });
  }
  if (skipped.length > 0) {
    console.warn(
      `[${opts.bank}] detail pages: ${skipped.length} skipped past maxPages=${maxPages}, keeping listing data`
    );
  }

  const tasks = toFetch.map((url) => async (): Promise<DetailFetchResult<T>> => {
    try {
      await sleep(delayMs);
      const { html, viaProxy } = await fetchOne(url, opts);
      try {
        const value = opts.parse(html, url);
        if (value === null || value === undefined) {
          return { url, value: null, error: "parse returned nothing", viaProxy };
        }
        return { url, value, viaProxy };
      } catch (err) {
        return { url, value: null, error: `parse failed: ${errorMessage(err)}`, viaProxy };
      }
    } catch (err) {
      return { url, value: null, error: errorMessage(err), viaProxy: false };
    }
  });

  const fetched = await pLimit(tasks, concurrency);
  for (const result of fetched) byUrl.set(result.url, result);

  const succeeded = fetched.filter((r) => r.value !== null).length;
  recordStats(opts.bank, {
    attempted: fetched.length,
    succeeded,
    failed: fetched.length - succeeded,
    viaProxy: fetched.filter((r) => r.viaProxy).length,
  });

  return urls.map((url) => byUrl.get(url)!);
}

/** The one-line per-bank count `crawler/run.ts` logs (spec 083). */
export function formatDetailFetchStats(bank: string, stats: DetailFetchStats): string {
  return (
    `[${bank}] detail pages: attempted=${stats.attempted} succeeded=${stats.succeeded} ` +
    `failed=${stats.failed} viaProxy=${stats.viaProxy}`
  );
}
