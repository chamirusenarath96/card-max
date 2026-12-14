/**
 * Deterministic, merchant-specific image placeholder (spec 086).
 *
 * Rendered by OfferImage when no stored image and no favicon resolves. Shows a
 * monogram (up to 2 initials) on a colour picked from a stable hash of the
 * normalised merchant name, plus a small category icon badge. Pure render —
 * no <img>, no fetch, no external URL — so it is identical on server and client.
 */
import {
  UtensilsCrossed,
  ShoppingBag,
  Plane,
  Home,
  Fuel,
  ShoppingCart,
  Tv,
  Sparkles,
  HeartPulse,
  CreditCard,
  Globe,
  Tag,
} from "lucide-react";
import type { Offer } from "../../../specs/data/offer.schema";

// ── Category icons ────────────────────────────────────────────────────────────

export const CATEGORY_ICONS: Record<string, React.ElementType> = {
  dining: UtensilsCrossed,
  shopping: ShoppingBag,
  travel: Plane,
  homecare: Home,
  fuel: Fuel,
  groceries: ShoppingCart,
  entertainment: Tv,
  wellness: Sparkles,
  healthcare: HeartPulse,
  installments: CreditCard,
  online: Globe,
  other: Tag,
};

// ── Palette ───────────────────────────────────────────────────────────────────

/**
 * Tailwind 700-level hues — every entry has ≥ 4.5:1 contrast with white text
 * (WCAG AA). Hex values (not classes) so the colour is data, testable, and not
 * dependent on Tailwind's class scanner.
 */
export const PLACEHOLDER_PALETTE: readonly string[] = [
  "#b91c1c", // red-700
  "#c2410c", // orange-700
  "#a16207", // yellow-700
  "#15803d", // green-700
  "#047857", // emerald-700
  "#0f766e", // teal-700
  "#0e7490", // cyan-700
  "#0369a1", // sky-700
  "#1d4ed8", // blue-700
  "#4338ca", // indigo-700
  "#6d28d9", // violet-700
  "#7e22ce", // purple-700
  "#a21caf", // fuchsia-700
  "#be185d", // pink-700
  "#be123c", // rose-700
  "#4d7c0f", // lime-700
];

/** Hue used for empty/whitespace merchant names (the "other" hue). */
export const FALLBACK_PLACEHOLDER_COLOR = "#475569"; // slate-600

// ── Pure helpers ──────────────────────────────────────────────────────────────

/** Lowercase, trim, collapse internal whitespace. */
export function normaliseMerchantName(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, " ");
}

/** 32-bit FNV-1a hash — stable across runtimes (server and browser). */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Palette colour for a merchant. Same normalised name → same colour, always. */
export function merchantColor(merchant: string): string {
  const key = normaliseMerchantName(merchant);
  if (!key) return FALLBACK_PLACEHOLDER_COLOR;
  return PLACEHOLDER_PALETTE[fnv1a(key) % PLACEHOLDER_PALETTE.length]!;
}

/** Split into user-perceived characters so surrogate pairs / combining marks stay intact. */
function graphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(segmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

const STARTS_WITH_ALNUM = /^[\p{L}\p{N}]/u;
const LEADING_NON_ALNUM = /^[^\p{L}\p{N}]+/u;

/**
 * Up to 2 initials for a merchant name:
 *   - bracketed suffixes ("(Pvt)", "[Kandy]") are removed
 *   - words split on whitespace and hyphens; leading punctuation stripped
 *   - a leading "The" is ignored when other words remain
 *   - 2+ words → first letters of the first two words; 1 word → first 2 characters
 *   - nothing usable → "?"
 */
export function merchantInitials(merchant: string): string {
  const cleaned = merchant.replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ");
  let words = cleaned
    .split(/[\s\-‐-―]+/)
    .map((w) => w.replace(LEADING_NON_ALNUM, ""))
    .filter((w) => STARTS_WITH_ALNUM.test(w));

  if (words.length > 1 && words[0]!.toLowerCase() === "the") words = words.slice(1);
  if (words.length === 0) return "?";

  if (words.length === 1) {
    const chars = graphemes(words[0]!).filter((c) => STARTS_WITH_ALNUM.test(c) || /\p{M}/u.test(c));
    return chars.slice(0, 2).join("").toUpperCase() || "?";
  }
  return (graphemes(words[0]!)[0]! + graphemes(words[1]!)[0]!).toUpperCase();
}

// ── Component ─────────────────────────────────────────────────────────────────

interface Props {
  offer: Pick<Offer, "merchant" | "category" | "bankDisplayName">;
}

export function MerchantPlaceholder({ offer }: Props) {
  const initials = merchantInitials(offer.merchant ?? "");
  const color = merchantColor(offer.merchant ?? "");
  const Icon = CATEGORY_ICONS[offer.category] ?? CATEGORY_ICONS.other!;

  return (
    <div
      data-testid="merchant-placeholder"
      data-color={color}
      className="absolute inset-0 flex flex-col items-center justify-center text-white"
      style={{ backgroundColor: color }}
    >
      <span
        data-testid="merchant-placeholder-badge"
        className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/20"
      >
        <Icon className="size-4 text-white" strokeWidth={1.75} aria-hidden />
      </span>
      <span
        data-testid="merchant-placeholder-initials"
        aria-hidden
        className="text-4xl font-bold leading-none tracking-wide"
      >
        {initials}
      </span>
      <span className="mt-2 px-3 text-center text-xs font-bold leading-snug">
        {offer.merchant}
      </span>
      <span className="mt-0.5 px-2 text-center text-[10px] font-semibold">
        {offer.bankDisplayName}
      </span>
    </div>
  );
}
