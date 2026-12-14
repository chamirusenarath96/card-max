/**
 * enrichMerchantImages — spec 086 Part 3 (AC8, AC9, AC10)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./logo", () => ({ resolveMerchantImage: vi.fn() }));

import { enrichMerchantImages, createMerchantImageMemo } from "./enrichMerchantImages";
import { resolveMerchantImage } from "./logo";
import type { ScrapedOffer } from "../../specs/data/offer.schema";

const offer = (merchant: string, merchantLogoUrl?: string): ScrapedOffer =>
  ({
    bank: "hnb",
    bankDisplayName: "HNB",
    title: `Offer at ${merchant}`,
    merchant,
    category: "dining",
    offerType: "other",
    sourceUrl: "https://example.com",
    scrapedAt: new Date(),
    ...(merchantLogoUrl !== undefined ? { merchantLogoUrl } : {}),
  }) as ScrapedOffer;

describe("enrichMerchantImages", () => {
  beforeEach(() => {
    vi.mocked(resolveMerchantImage).mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("memoises per merchant: 3 offers, 2 merchants → 2 resolver calls (AC8)", async () => {
    const resolver = vi.fn(async (_e: string | undefined, m: string) => `https://img.example.com/${m.length}.png`);
    const { offers, stats } = await enrichMerchantImages(
      [offer("Keells"), offer("KEELLS "), offer("Arpico")],
      { resolver },
    );
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver).toHaveBeenCalledWith(undefined, "Keells");
    expect(offers.every((o) => o.merchantLogoUrl?.startsWith("https://img.example.com/"))).toBe(true);
    expect(stats).toEqual({ missing: 3, resolved: 3, resolverCalls: 2 });
  });

  it("shares a memo across invocations (one call per merchant per run)", async () => {
    const resolver = vi.fn(async () => "https://img.example.com/x.png");
    const memo = createMerchantImageMemo();
    await enrichMerchantImages([offer("Keells")], { resolver, memo });
    const second = await enrichMerchantImages([offer("Keells")], { resolver, memo });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(second.stats.resolverCalls).toBe(0);
    expect(second.offers[0]!.merchantLogoUrl).toBe("https://img.example.com/x.png");
  });

  it("offer with a scraped URL → resolver not called, URL kept (AC8, AC10)", async () => {
    const resolver = vi.fn(async () => "https://img.example.com/other.png");
    const { offers } = await enrichMerchantImages([offer("Keells", "https://bank.lk/keells.jpg")], { resolver });
    expect(resolver).not.toHaveBeenCalled();
    expect(offers[0]!.merchantLogoUrl).toBe("https://bank.lk/keells.jpg");
  });

  it("resolver throws → offer kept without image and a warning is logged (AC9)", async () => {
    const resolver = vi.fn(async () => {
      throw new Error("timeout");
    });
    const { offers, stats } = await enrichMerchantImages([offer("Keells")], { resolver, logPrefix: "[hnb]" });
    expect(offers).toHaveLength(1);
    expect(offers[0]!.merchantLogoUrl).toBeUndefined();
    expect(stats.resolved).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[hnb] merchant image resolution failed"));
  });

  it("resolver returns undefined (e.g. Brandfetch budget exhausted) → no image stored", async () => {
    const resolver = vi.fn(async () => undefined);
    const { offers } = await enrichMerchantImages([offer("Unknown Place")], { resolver });
    expect(offers[0]!.merchantLogoUrl).toBeUndefined();
    expect("merchantLogoUrl" in offers[0]!).toBe(false);
  });

  it("skips offers with an empty merchant name", async () => {
    const resolver = vi.fn(async () => "https://img.example.com/x.png");
    await enrichMerchantImages([offer("  ")], { resolver });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("uses logo.ts resolveMerchantImage by default", async () => {
    vi.mocked(resolveMerchantImage).mockResolvedValue("https://img.example.com/default.png");
    const { offers } = await enrichMerchantImages([offer("Keells")]);
    expect(resolveMerchantImage).toHaveBeenCalledWith(undefined, "Keells");
    expect(offers[0]!.merchantLogoUrl).toBe("https://img.example.com/default.png");
  });
});
