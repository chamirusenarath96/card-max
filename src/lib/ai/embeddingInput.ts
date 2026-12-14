/**
 * The text embedded for one offer, its change hash, and stale-vector detection.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md
 *       (Architecture Decision §2; Data Contract; AC3, AC17)
 */
import { createHash } from "node:crypto";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "./embeddingProfile";

/**
 * Version of `buildEmbeddingInput()`'s output format. Bump it whenever the
 * composed text changes shape, so every stored vector is marked stale.
 */
export const EMBEDDING_INPUT_VERSION = 1;

/** Max description characters folded into the embedding input (keeps inputs well under model token limits). */
export const EMBEDDING_DESCRIPTION_CHARS = 1000;

export interface EmbeddingInputFields {
  bank: string;
  bankDisplayName?: string;
  merchant: string;
  title: string;
  description?: string;
  discountLabel?: string;
  category: string;
}

/**
 * Composed fields, not `semanticSummary` (Architecture Decision §2):
 * deterministic, available for every offer, and hashable for change detection.
 */
export function buildEmbeddingInput(offer: EmbeddingInputFields): string {
  const description = offer.description?.slice(0, EMBEDDING_DESCRIPTION_CHARS).trim();
  return [
    offer.title,
    `Merchant: ${offer.merchant}`,
    `Category: ${offer.category}`,
    offer.discountLabel ? `Discount: ${offer.discountLabel}` : "",
    `Bank: ${offer.bankDisplayName ?? offer.bank}`,
    description ? description : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** SHA-256 (hex) of the composed input text — stored as `embeddingInputHash`. */
export function hashEmbeddingInput(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Version metadata stored next to every vector (Data Contract). */
export interface EmbeddingMetadata {
  embeddingModel?: string;
  embeddingDims?: number;
  embeddingInputVersion?: number;
  embeddingInputHash?: string;
}

/**
 * A vector is stale when any of model, dims, input version or input hash
 * differs from the current profile/input (AC17) — including when the offer has
 * never been embedded.
 */
export function isEmbeddingStale(meta: EmbeddingMetadata, currentInputHash: string): boolean {
  return (
    meta.embeddingModel !== EMBEDDING_PROFILE_ID ||
    meta.embeddingDims !== EMBEDDING_DIMS ||
    meta.embeddingInputVersion !== EMBEDDING_INPUT_VERSION ||
    meta.embeddingInputHash !== currentInputHash
  );
}
