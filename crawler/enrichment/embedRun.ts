/**
 * Offer embedding job entrypoint — run by `.github/workflows/embed.yml`.
 * Spec: specs/features/101-offer-embedding-job.md (AC1, AC7)
 *
 * Embeds every active offer whose vector is missing or stale, paced to the
 * Gemini free tier, then upserts the vectors (see `embedOffers.ts`). The same
 * run is the backfill: dispatch the workflow or run `npm run embed` to fill
 * vectors on demand. Re-running is safe — current vectors are skipped.
 *
 * Exit codes: 0 whenever the job ran, even if embedding halted on quota or
 * some batches failed (those offers stay stale for the next run); 1 only for
 * missing env vars or a DB connection failure.
 *
 * Usage: npm run embed
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();

import { connectDb, disconnectDb } from "../utils/db";
import { runEmbedding } from "./embedOffers";
import { selectEmbeddingTransportKind } from "../../src/lib/ai/embeddingProfile";

export async function main(): Promise<number> {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri || !selectEmbeddingTransportKind()) {
    console.error("[embedding] MONGODB_URI and AI_GATEWAY_API_KEY (or GEMINI_API_KEY) are required");
    return 1;
  }

  await connectDb(mongoUri);
  try {
    const summary = await runEmbedding();
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...summary }, null, 2));
    if (summary.halted || summary.deferred > 0) {
      console.warn("[embedding] Not every stale offer was embedded — the next run picks up the rest.");
    }
    return 0;
  } finally {
    await disconnectDb();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("crawler/enrichment/embedRun.ts")) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[embedding] Fatal error:", err);
      process.exit(1);
    });
}
