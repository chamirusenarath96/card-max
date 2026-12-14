/**
 * Fill missing `merchantLogoUrl`s at scrape time (spec 086 Part 3).
 *
 * Runs between normalizeOfferDates() and upsertOffers() in crawler/run.ts. For
 * every offer the scraper returned WITHOUT an image, resolveMerchantImage() is
 * called — at most once per distinct merchant per run (the memo is shared by
 * all banks, and stores the in-flight promise so parallel banks don't race).
 * Brandfetch's per-run budget is enforced inside logo.ts itself.
 *
 * Never throws: a resolver failure is logged and the offer is kept without an
 * image (OfferImage renders the merchant placeholder at view time).
 * A non-empty scraped `merchantLogoUrl` is never replaced.
 */
import { resolveMerchantImage as defaultResolver } from "./logo";
import type { ScrapedOffer } from "../../specs/data/offer.schema";

export type MerchantImageResolver = (
  existingUrl: string | undefined,
  merchant: string,
) => Promise<string | undefined>;

export type MerchantImageMemo = Map<string, Promise<string | undefined>>;

export interface EnrichMerchantImagesStats {
  /** Offers that arrived without an image. */
  missing: number;
  /** Of those, offers that got a resolved image. */
  resolved: number;
  /** Resolver calls actually made by this invocation (memo misses). */
  resolverCalls: number;
}

export function createMerchantImageMemo(): MerchantImageMemo {
  return new Map();
}

function memoKey(merchant: string): string {
  return merchant.toLowerCase().trim().replace(/\s+/g, " ");
}

export async function enrichMerchantImages<T extends ScrapedOffer>(
  offers: T[],
  options: {
    memo?: MerchantImageMemo;
    resolver?: MerchantImageResolver;
    logPrefix?: string;
  } = {},
): Promise<{ offers: T[]; stats: EnrichMerchantImagesStats }> {
  const memo = options.memo ?? createMerchantImageMemo();
  const resolver = options.resolver ?? defaultResolver;
  const prefix = options.logPrefix ?? "[images]";
  const stats: EnrichMerchantImagesStats = { missing: 0, resolved: 0, resolverCalls: 0 };

  const resolveFor = (merchant: string): Promise<string | undefined> => {
    const key = memoKey(merchant);
    const cached = memo.get(key);
    if (cached) return cached;
    stats.resolverCalls++;
    const pending = Promise.resolve()
      .then(() => resolver(undefined, merchant))
      .catch((err: unknown) => {
        console.warn(
          `${prefix} merchant image resolution failed for "${merchant}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return undefined;
      });
    memo.set(key, pending);
    return pending;
  };

  const out = await Promise.all(
    offers.map(async (offer) => {
      if (offer.merchantLogoUrl && offer.merchantLogoUrl.trim() !== "") return offer;
      if (!offer.merchant || offer.merchant.trim() === "") return offer;
      stats.missing++;
      const url = await resolveFor(offer.merchant);
      if (!url) return offer;
      stats.resolved++;
      return { ...offer, merchantLogoUrl: url };
    }),
  );

  return { offers: out, stats };
}
