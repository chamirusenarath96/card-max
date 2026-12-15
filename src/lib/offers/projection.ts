/**
 * Fields that must never leave the server in an Offer payload.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (§3, AC14)
 *
 * `find()`/`findById()` already drop `embedding` via the model's
 * `select: false`; aggregate pipelines bypass that, so every `$project` stage
 * that shapes offers for a response spreads this constant. `embedding_v2` is
 * listed ahead of the blue/green re-embedding path (§3) so it is covered from
 * day one.
 */
export const OFFER_PUBLIC_PROJECTION = {
  __v: 0,
  embedding: 0,
  embedding_v2: 0,
} as const;
