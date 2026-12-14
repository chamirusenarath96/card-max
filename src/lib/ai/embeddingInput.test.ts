/**
 * Embedding input, hash and stale detection — unit tests
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (AC3, AC17)
 */
import { describe, it, expect } from "vitest";
import {
  EMBEDDING_DESCRIPTION_CHARS,
  EMBEDDING_INPUT_VERSION,
  buildEmbeddingInput,
  hashEmbeddingInput,
  isEmbeddingStale,
} from "./embeddingInput";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "./embeddingProfile";

const OFFER = {
  bank: "hnb",
  bankDisplayName: "HNB",
  merchant: "Ministry of Crab",
  title: "20% off dinner",
  description: "Valid on weekends.",
  discountLabel: "20% off",
  category: "dining",
};

describe("buildEmbeddingInput", () => {
  it("composes title, merchant, category, discount, bank and description", () => {
    expect(buildEmbeddingInput(OFFER)).toBe(
      [
        "20% off dinner",
        "Merchant: Ministry of Crab",
        "Category: dining",
        "Discount: 20% off",
        "Bank: HNB",
        "Valid on weekends.",
      ].join("\n")
    );
  });

  it("falls back to the bank id and drops empty optional lines", () => {
    const text = buildEmbeddingInput({ ...OFFER, bankDisplayName: undefined, discountLabel: undefined, description: "  " });
    expect(text).toBe("20% off dinner\nMerchant: Ministry of Crab\nCategory: dining\nBank: hnb");
  });

  it("caps the description", () => {
    const text = buildEmbeddingInput({ ...OFFER, description: "x".repeat(5000) });
    expect(text.split("\n").at(-1)).toHaveLength(EMBEDDING_DESCRIPTION_CHARS);
  });
});

describe("hashEmbeddingInput", () => {
  it("is a stable SHA-256 hex digest", () => {
    const a = hashEmbeddingInput("hello");
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(hashEmbeddingInput("hello")).toBe(a);
    expect(hashEmbeddingInput("hello!")).not.toBe(a);
  });
});

describe("isEmbeddingStale (AC17)", () => {
  const hash = hashEmbeddingInput(buildEmbeddingInput(OFFER));
  const fresh = {
    embeddingModel: EMBEDDING_PROFILE_ID,
    embeddingDims: EMBEDDING_DIMS,
    embeddingInputVersion: EMBEDDING_INPUT_VERSION,
    embeddingInputHash: hash,
  };

  it("is fresh when model, dims, input version and hash all match", () => {
    expect(isEmbeddingStale(fresh, hash)).toBe(false);
  });

  it("is stale when the offer was never embedded", () => {
    expect(isEmbeddingStale({}, hash)).toBe(true);
  });

  it.each([
    ["model", { embeddingModel: "google/text-embedding-004" }],
    ["dims", { embeddingDims: 1536 }],
    ["input version", { embeddingInputVersion: EMBEDDING_INPUT_VERSION + 1 }],
    ["input hash", { embeddingInputHash: "0".repeat(64) }],
  ])("is stale when the %s changes", (_field, patch) => {
    expect(isEmbeddingStale({ ...fresh, ...patch }, hash)).toBe(true);
  });
});
