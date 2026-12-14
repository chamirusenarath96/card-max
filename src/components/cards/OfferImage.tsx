"use client";

/**
 * Smart offer image with three-level fallback:
 *
 *  1. Scraped / stored image URL  (merchantLogoUrl from DB)
 *  2. Clearbit Logo API           (fast, deterministic, works for known brands)
 *  3. Merchant monogram placeholder (deterministic initials + colour, no network — spec 086)
 */
import { useState } from "react";
import Image from "next/image";
import type { Offer } from "../../../specs/data/offer.schema";
import { buildFaviconFallbackUrl } from "../../../crawler/utils/logo";
import { MerchantPlaceholder } from "./MerchantPlaceholder";

// ── Props ─────────────────────────────────────────────────────────────────────

interface Props {
  offer: Pick<Offer, "merchantLogoUrl" | "merchant" | "category" | "title" | "bankDisplayName">;
  bankColor: string;
  sizes?: string;
  imgClassName?: string;
}

// ── Component ─────────────────────────────────────────────────────────────────

type Stage = "primary" | "clearbit" | "icon";

export function OfferImage({ offer, sizes, imgClassName }: Props) {
  const faviconUrl = buildFaviconFallbackUrl(offer.merchant);

  const [stage, setStage] = useState<Stage>(
    offer.merchantLogoUrl ? "primary" : faviconUrl ? "clearbit" : "icon"
  );

  function advanceStage() {
    setStage((s) => {
      if (s === "primary") return faviconUrl ? "clearbit" : "icon";
      if (s === "clearbit") return "icon";
      return "icon";
    });
  }

  // Stage 3 — merchant monogram placeholder (no network, always renders)
  if (stage === "icon") {
    return <MerchantPlaceholder offer={offer} />;
  }

  const src = stage === "primary" ? offer.merchantLogoUrl! : faviconUrl!;

  return (
    <Image
      src={src}
      alt={offer.merchant}
      fill
      sizes={sizes ?? "(max-width: 768px) 100vw, 33vw"}
      className={imgClassName ?? "object-contain p-3"}
      onError={advanceStage}
      // Skip Next.js image optimisation for all external URLs:
      // - "primary" (bank CDN images) — bank servers often block Vercel's optimisation
      //   server IPs, so let the browser fetch directly instead.
      // - "clearbit" — Clearbit redirects; optimisation breaks redirect following.
      unoptimized
      // "primary" only — some banks' hotlink protection rejects the request based on
      // the browser's Referer header even though the same URL works with none.
      referrerPolicy={stage === "primary" ? "no-referrer" : undefined}
    />
  );
}
