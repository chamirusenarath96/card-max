/**
 * One-off backfill: embed every active offer that has no (or a stale) vector.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 1, AC3)
 *
 * Deliberately NOT named `migrate-*.ts`: the CD `migrate` job runs those on
 * every deploy with only MONGODB_URI, while this needs GEMINI_API_KEY too.
 * The daily enrichment run already embeds every stale offer, so this script is
 * only for filling vectors right away instead of waiting for the next run.
 *
 * ── Idempotency ──────────────────────────────────────────────────────────────
 * runEmbedding() only touches offers whose stored model / dims / input version
 * / input hash differ from the current profile, so a second run is a no-op.
 * On quota exhaustion it stops cleanly; re-run later to finish.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Usage: npm run backfill:embeddings
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import { connectDb, disconnectDb } from "../crawler/utils/db";
import { runEmbedding } from "../crawler/enrichment/embedOffers";

export async function main(): Promise<number> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri || !process.env.GEMINI_API_KEY) {
    console.error("[backfill-087] MONGODB_URI and GEMINI_API_KEY are required");
    return 1;
  }

  await connectDb(mongoUri);
  try {
    const summary = await runEmbedding();
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...summary }, null, 2));
    if (summary.halted) {
      console.warn("[backfill-087] Halted early (quota) — re-run later to embed the rest.");
    }
    return 0;
  } finally {
    await disconnectDb();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/backfill-087-embeddings.ts")) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
