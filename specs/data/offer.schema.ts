/**
 * offer.schema.ts — SINGLE SOURCE OF TRUTH for the Offer data model
 *
 * All Mongoose models, API responses, and UI types are derived from this schema.
 * Do NOT define offer types elsewhere — import from here.
 */
import { z } from "zod";

export const BankSchema = z.enum([
  "commercial_bank",
  "sampath_bank",
  "hnb",
  "nations_trust_bank",
  "amex_ntb",
  "peoples_bank",
  "bank_of_ceylon",
  "dfcc_bank",
]);

/**
 * Consolidated category set (spec 048) — `lodging` merged into `travel` and
 * `clothing` merged into `shopping`; see README's category mapping table for
 * the full audit and reasoning. `wellness` and `healthcare` remain distinct
 * (confirmed semantically different by scraper source taxonomies).
 */
export const CategorySchema = z.enum([
  "dining",
  "shopping",
  "travel",
  "homecare",
  "fuel",
  "groceries",
  "entertainment",
  "wellness",
  "healthcare",
  "installments",
  "online",
  "other",
]);

/**
 * How the discount is structured.
 * Used to enable filtering by type (e.g. only BOGO, only percentage ≥ 20%).
 *
 * percentage   – "15% off", "Up to 45% discount", "20% savings"
 * cashback     – "10% cashback", "Rs. 500 cashback on spend"
 * bogo         – "Buy 1 Get 1 Free", "Buy 2 Get 1"
 * installment  – "0% interest – 12 months", "Easy Pay 24 months"
 * fixed_amount – "Rs. 1,000 off on bills above Rs. 5,000"
 * points       – "Double Points every Tuesday", "5x Miles"
 * free_item    – "Complimentary dessert", "Free item with purchase"
 * other        – anything that doesn't fit the above categories
 */
export const OfferTypeSchema = z.enum([
  "percentage",
  "cashback",
  "bogo",
  "installment",
  "fixed_amount",
  "points",
  "free_item",
  "other",
]);

export const OfferSchema = z.object({
  _id: z.string().optional(),

  // Bank details
  bank: BankSchema,
  bankDisplayName: z.string().min(1),

  // Offer content
  title: z.string().min(1).max(300),
  description: z.string().max(2000).optional(),

  /**
   * Structured discount fields — prefer these over discountLabel for queries.
   *
   * offerType         – enum classifying the nature of the deal
   * discountPercentage – numeric value when offerType is "percentage" or "cashback"
   *                      e.g. "Up to 45% off" → 45
   * discountLabel      – original human-readable string for display
   *                      e.g. "Up to 45% off", "Buy 1 Get 1 Free"
   */
  offerType: OfferTypeSchema.default("other"),
  discountPercentage: z.number().min(0).max(100).optional(),
  discountLabel: z.string().max(100).optional(),

  category: CategorySchema,

  // Merchant / location
  merchant: z.string().min(1).max(200),
  merchantLogoUrl: z.string().url().optional(),

  /**
   * Validity (spec 084 — both required on every stored offer). A calendar day
   * D is stored as UTC midnight; validUntil is inclusive. When the bank gives
   * no date, the crawler's fallback rule fills it (first-seen date /
   * scrapedAt + 7 days, rolling) and sets the matching `…Inferred` flag.
   */
  validFrom: z.coerce.date(),
  validUntil: z.coerce.date(),
  /** true when validFrom came from the fallback rule (first-seen), not from the bank */
  validFromInferred: z.boolean().optional(),
  /** true when validUntil came from the fallback rule (rolling scrapedAt + 7 days), not from the bank */
  validUntilInferred: z.boolean().optional(),
  /** Weekdays the offer is redeemable on, 0 = Sunday … 6 = Saturday; absent = every day */
  applicableWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(6).optional(),
  isExpired: z.boolean().default(false),

  // Source
  sourceUrl: z.string().url(),
  scrapedAt: z.coerce.date(),

  /**
   * AI-assisted enrichment (spec 044) — all optional so non-enriched offers
   * and scraper output remain valid without them.
   *
   * semanticSummary  – cleaned text used as the embedding/search input
   * embedding        – vector representation (dimension depends on chosen model)
   * applicableDates  – resolved ISO date strings within [validFrom, validUntil]
   *                     on which the offer is actually redeemable. Sorted,
   *                     deduped "YYYY-MM-DD" (UTC calendar days); written by
   *                     the crawler's date normalisation (spec 084) and by
   *                     enrichment (spec 044)
   * enrichmentStatus – tracks which offers still need (re-)processing without
   *                     blocking the main crawler upsert path
   *
   * Embedding version metadata (spec 087, Data Contract / AC17) — written with
   * every vector; a change to model, dims, input version or input hash marks
   * the vector stale. `embedding` itself is never returned by any API (AC14).
   * embeddingModel        – profile id, e.g. "google/gemini-embedding-001"
   * embeddingDims         – vector length; must equal the index's numDimensions
   * embeddingInputVersion – version of buildEmbeddingInput()'s text format
   * embeddingInputHash    – SHA-256 (hex) of the composed input text
   * embeddedAt            – when the vector was written
   */
  semanticSummary: z.string().optional(),
  embedding: z.array(z.number()).optional(),
  embeddingModel: z.string().optional(),
  embeddingDims: z.number().int().positive().optional(),
  embeddingInputVersion: z.number().int().positive().optional(),
  embeddingInputHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  embeddedAt: z.coerce.date().optional(),
  applicableDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  enrichmentStatus: z.enum(["pending", "done", "failed"]).optional(),

  // Meta
  createdAt: z.coerce.date().optional(),
  updatedAt: z.coerce.date().optional(),
});

export type Offer = z.infer<typeof OfferSchema>;
export type Bank = z.infer<typeof BankSchema>;
export type Category = z.infer<typeof CategorySchema>;
export type OfferType = z.infer<typeof OfferTypeSchema>;

// Input schema for creating/upserting (no _id, timestamps handled by DB)
export const OfferInputSchema = OfferSchema.omit({
  _id: true,
  createdAt: true,
  updatedAt: true,
  isExpired: true,
}).extend({
  isExpired: z.boolean().default(false).optional(),
});

export type OfferInput = z.infer<typeof OfferInputSchema>;

/**
 * What scrapers return before date normalisation (spec 084): identical to
 * OfferInput except that the bank may not provide validity dates.
 * `crawler/utils/normalizeOfferDates.ts` turns these into OfferInput.
 */
export const ScrapedOfferSchema = OfferInputSchema.extend({
  validFrom: z.coerce.date().optional(),
  validUntil: z.coerce.date().optional(),
});

export type ScrapedOffer = z.infer<typeof ScrapedOfferSchema>;

/**
 * Schema for API query params on GET /api/offers
 *
 * Filtering dimensions:
 *   bank, category, merchant  – standard dimension filters
 *   offerType                 – filter by deal structure
 *   minDiscount / maxDiscount – filter by numeric percentage (requires offerType=percentage|cashback)
 *   activeOn                  – ISO date; returns offers whose validity period contains this date
 *   activeFrom / activeTo     – ISO date range; returns offers overlapping [activeFrom, activeTo]
 *   includeExpired            – "true" to include isExpired=true offers (default: false)
 *   q                         – full-text search on title, description, merchant
 *   page / limit              – pagination
 */
/** Sort values. `discountDesc` = highest `discountPercentage` first (spec 097). */
export const SortSchema = z.enum(["latest", "expiringSoon", "discountDesc"]);

/**
 * Normalises a query-param value so the schema accepts both a single string
 * (e.g. `bank=hnb`) and a repeated-param array (e.g. `bank=hnb&bank=combank`).
 * An empty array or absent value normalises to `undefined`.
 */
function toArray<T extends z.ZodTypeAny>(inner: T) {
  return z.preprocess(
    (v) =>
      v === undefined || v === null || (Array.isArray(v) && v.length === 0)
        ? undefined
        : Array.isArray(v)
          ? v
          : [v],
    z.array(inner).optional(),
  );
}

export const OfferQuerySchema = z.object({
  bank: toArray(BankSchema),
  category: toArray(CategorySchema),
  merchant: z.string().optional(),
  offerType: toArray(OfferTypeSchema),
  minDiscount: z.coerce.number().min(0).max(100).optional(),
  maxDiscount: z.coerce.number().min(0).max(100).optional(),
  activeOn: z.coerce.date().optional(),
  activeFrom: z.coerce.date().optional(),
  activeTo: z.coerce.date().optional(),
  includeExpired: z
    .string()
    .transform((v) => v === "true")
    .optional(),
  q: z.string().optional(),
  sort: SortSchema.default("latest"),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export type OfferQuery = z.infer<typeof OfferQuerySchema>;

// Bank metadata for display
export const BANK_METADATA: Record<
  Bank,
  { displayName: string; color: string; website: string }
> = {
  commercial_bank: {
    displayName: "Commercial Bank",
    color: "#1B3A6B",
    website: "https://www.combank.lk",
  },
  sampath_bank: {
    displayName: "Sampath Bank",
    color: "#E31E24",
    website: "https://www.sampath.lk",
  },
  hnb: {
    displayName: "Hatton National Bank",
    color: "#00539F",
    website: "https://www.hnb.lk",
  },
  nations_trust_bank: {
    displayName: "Nations Trust Bank",
    color: "#004B87",
    website: "https://www.nationstrust.com",
  },
  amex_ntb: {
    displayName: "American Express (NTB)",
    color: "#016FD0",
    website: "https://www.americanexpress.lk",
  },
  peoples_bank: {
    displayName: "People's Bank",
    color: "#B22222",
    website: "https://www.peoplesbank.lk",
  },
  bank_of_ceylon: {
    displayName: "Bank of Ceylon",
    color: "#006B3F",
    website: "https://www.boc.lk",
  },
  dfcc_bank: {
    displayName: "DFCC Bank",
    // `--dfcc-red` in dfcc.lk's own stylesheet (spec 091 Notes)
    color: "#E62222",
    website: "https://www.dfcc.lk",
  },
};
