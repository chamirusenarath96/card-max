/**
 * Vectors never leave the server — unit tests
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (AC14)
 */
import { describe, it, expect } from "vitest";
import { OFFER_PUBLIC_PROJECTION } from "./projection";
import { OfferModel } from "../models/offer.model";

describe("OFFER_PUBLIC_PROJECTION", () => {
  it("excludes __v, embedding and the blue/green embedding_v2 field", () => {
    expect(OFFER_PUBLIC_PROJECTION).toEqual({ __v: 0, embedding: 0, embedding_v2: 0 });
  });
});

describe("Offer model", () => {
  it("deselects embedding by default so find()/findById() never return it", () => {
    expect(OfferModel.schema.path("embedding").options.select).toBe(false);
  });

  it("stores the embedding version metadata fields (AC17)", () => {
    for (const field of [
      "embeddingModel",
      "embeddingDims",
      "embeddingInputVersion",
      "embeddingInputHash",
      "embeddedAt",
    ]) {
      expect(OfferModel.schema.path(field)).toBeDefined();
    }
  });
});
