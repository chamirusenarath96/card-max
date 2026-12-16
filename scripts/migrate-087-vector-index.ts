/**
 * Migration: create (or update) the Atlas Vector Search index on offers.embedding.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 2, §3)
 *
 * The index definition lives in `src/lib/search/vectorSearch.ts`
 * (`OFFER_VECTOR_INDEX`) so the query helper and the index can't drift apart.
 *
 * ── Idempotency guarantee ──────────────────────────────────────────────────
 * Lists the collection's search indexes first:
 *   - no index named `offers_vector`      → create it
 *   - exists with the same definition     → no-op
 *   - exists with a different definition  → updateSearchIndex (Atlas rebuilds
 *     it in place; queries degrade to the category/keyword fallbacks while it
 *     builds)
 * Index builds are asynchronous on Atlas; the script does not wait for READY.
 * Uses the Mongoose model's search-index helpers — no raw driver calls.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Usage: npx tsx scripts/migrate-087-vector-index.ts
 * Requires MONGODB_URI in .env.local or the environment.
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import { fileURLToPath } from "url";
import { isDeepStrictEqual } from "node:util";
import { connectDb, disconnectDb } from "../crawler/utils/db";
import { OfferModel } from "../src/lib/models/offer.model";
import { OFFER_VECTOR_INDEX } from "../src/lib/search/vectorSearch";

export type VectorIndexAction = "created" | "updated" | "unchanged";

/** Plain-JSON copy of the definition (drops `readonly` tuples for the driver types). */
function desiredDefinition(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(OFFER_VECTOR_INDEX.definition)) as Record<string, unknown>;
}

/** Atlas may echo fields in another order; compare as sets keyed by path + type. */
function sameDefinition(existing: unknown, desired: Record<string, unknown>): boolean {
  const norm = (def: unknown) => {
    const fields = ((def as { fields?: Record<string, unknown>[] } | undefined)?.fields ?? []).map((f) =>
      JSON.stringify(Object.fromEntries(Object.entries(f).sort(([a], [b]) => a.localeCompare(b)))),
    );
    return fields.sort();
  };
  return isDeepStrictEqual(norm(existing), norm(desired));
}

export async function ensureVectorIndex(): Promise<VectorIndexAction> {
  const desired = desiredDefinition();
  const indexes = await OfferModel.listSearchIndexes();
  const existing = indexes.find((idx) => idx.name === OFFER_VECTOR_INDEX.name);

  if (!existing) {
    await OfferModel.createSearchIndex({
      name: OFFER_VECTOR_INDEX.name,
      type: OFFER_VECTOR_INDEX.type,
      definition: desired,
    });
    console.log(`[migrate] ✅ Created vector index "${OFFER_VECTOR_INDEX.name}" (building asynchronously)`);
    return "created";
  }

  const current = (existing as { latestDefinition?: unknown }).latestDefinition;
  if (sameDefinition(current, desired)) {
    console.log(`[migrate] Vector index "${OFFER_VECTOR_INDEX.name}" already up to date — no changes.`);
    return "unchanged";
  }

  await OfferModel.updateSearchIndex(OFFER_VECTOR_INDEX.name, desired);
  console.log(`[migrate] ✅ Updated vector index "${OFFER_VECTOR_INDEX.name}" definition (rebuilding)`);
  return "updated";
}

export async function main(): Promise<void> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("[migrate] MONGODB_URI is required");
    process.exit(1);
  }
  await connectDb(mongoUri);
  try {
    await ensureVectorIndex();
  } finally {
    await disconnectDb();
  }
}

// Only auto-run when executed directly, not when imported by the test.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[migrate] Fatal error:", err);
    process.exit(1);
  });
}
