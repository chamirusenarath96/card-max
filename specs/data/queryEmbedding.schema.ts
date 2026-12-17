/**
 * Query-embedding cache entry — source of truth for the `QueryEmbedding` model.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (§3, AC15)
 *
 * One document per (normalised query, embedding model, dims). Stored with a
 * TTL so popular searches skip the embedding call for a week, and a profile
 * change never reuses a vector made by another model (Edge Cases).
 */
import { z } from "zod";

export const QueryEmbeddingSchema = z.object({
  /** `normalizeQuery()` output: trimmed, lower-cased, whitespace collapsed. */
  query: z.string().min(1).max(500),
  embeddingModel: z.string().min(1),
  embeddingDims: z.number().int().positive(),
  embedding: z.array(z.number().finite()).min(1),
  createdAt: z.date(),
});

export type QueryEmbedding = z.infer<typeof QueryEmbeddingSchema>;
