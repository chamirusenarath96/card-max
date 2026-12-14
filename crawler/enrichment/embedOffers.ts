/**
 * Stage 1 of spec 087 — populate offer embeddings during the enrichment run.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (AC3, AC4, AC13, AC17)
 *
 * Embeds every non-expired offer whose vector is missing or stale (model,
 * dims, input version or input-text hash changed). Unchanged offers are never
 * re-embedded. Runs inside the enrichment workflow only — the crawler never
 * calls it — and never throws for provider trouble:
 *   - quota exhaustion (429) or a missing key → log and stop embedding for this
 *     run; the remaining offers stay stale and are picked up next run
 *   - any other provider error / bad response → log, skip that batch, carry on
 *     with the remaining batches
 * The first run after deploy is also the backfill (every offer starts stale);
 * `scripts/backfill-087-embeddings.ts` runs the same function on demand.
 */
import { OfferModel } from "../../src/lib/models/offer.model";
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  EmbeddingError,
  embedDocuments,
  type EmbeddingTransport,
} from "../../src/lib/ai/embeddingProfile";
import {
  EMBEDDING_INPUT_VERSION,
  buildEmbeddingInput,
  hashEmbeddingInput,
  isEmbeddingStale,
  type EmbeddingInputFields,
  type EmbeddingMetadata,
} from "../../src/lib/ai/embeddingInput";

/** Fields read per offer: the embedding input + version metadata — never the vector itself. */
export const EMBEDDING_CANDIDATE_FIELDS =
  "bank bankDisplayName merchant title description discountLabel category " +
  "embeddingModel embeddingDims embeddingInputVersion embeddingInputHash";

type CandidateDoc = EmbeddingInputFields & EmbeddingMetadata & { _id: unknown };

interface PendingEmbed {
  /** Offer `_id` as a string — Mongoose casts it back to an ObjectId in the filter. */
  id: string;
  label: string;
  text: string;
  hash: string;
}

export interface EmbeddingRunSummary {
  /** Non-expired offers inspected. */
  candidates: number;
  /** Offers whose vector was missing or stale. */
  stale: number;
  embedded: number;
  /** Stale offers not embedded this run (skipped batch, write error, or halted). */
  failed: number;
  /** True when quota exhaustion / missing key stopped embedding early. */
  halted: boolean;
}

export interface RunEmbeddingOptions {
  /** Injected in tests; defaults to the profile's Gemini transport. */
  transport?: EmbeddingTransport;
  now?: () => Date;
}

export function selectStaleOffers(docs: readonly CandidateDoc[]): PendingEmbed[] {
  return docs.flatMap((doc) => {
    const text = buildEmbeddingInput(doc);
    const hash = hashEmbeddingInput(text);
    if (!isEmbeddingStale(doc, hash)) return [];
    return [{ id: String(doc._id), label: `[${doc.bank}] ${doc.merchant} — "${doc.title}"`, text, hash }];
  });
}

export async function runEmbedding(options: RunEmbeddingOptions = {}): Promise<EmbeddingRunSummary> {
  const now = options.now ?? (() => new Date());

  const docs = (await OfferModel.find({ isExpired: { $ne: true } })
    .select(EMBEDDING_CANDIDATE_FIELDS)
    .lean()) as unknown as CandidateDoc[];

  const pending = selectStaleOffers(docs);
  const summary: EmbeddingRunSummary = {
    candidates: docs.length,
    stale: pending.length,
    embedded: 0,
    failed: 0,
    halted: false,
  };
  console.log(`[embedding] ${pending.length} of ${docs.length} active offer(s) need (re-)embedding`);

  for (let start = 0; start < pending.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = pending.slice(start, start + EMBEDDING_BATCH_SIZE);

    let vectors: number[][];
    try {
      // `undefined` → the profile's default (Gemini) transport.
      vectors = await embedDocuments(batch.map((p) => p.text), options.transport);
    } catch (err) {
      const code = err instanceof EmbeddingError ? err.code : "provider";
      const message = (err as Error)?.message ?? String(err);
      if (code === "quota" || code === "config") {
        summary.halted = true;
        summary.failed += pending.length - start;
        console.warn(
          `[embedding] ${code === "quota" ? "Quota exhausted" : "Not configured"} (${message}) — ` +
            `stopping; ${pending.length - start} offer(s) stay stale for the next run.`
        );
        break;
      }
      summary.failed += batch.length;
      console.warn(
        `[embedding] Batch of ${batch.length} failed (${code}: ${message}) — skipping it, ` +
          `first offer: ${batch[0].label}`
      );
      continue;
    }

    const embeddedAt = now();
    try {
      await OfferModel.bulkWrite(
        batch.map((p, i) => ({
          updateOne: {
            filter: { _id: p.id },
            update: {
              $set: {
                embedding: vectors[i],
                embeddingModel: EMBEDDING_PROFILE_ID,
                embeddingDims: EMBEDDING_DIMS,
                embeddingInputVersion: EMBEDDING_INPUT_VERSION,
                embeddingInputHash: p.hash,
                embeddedAt,
              },
            },
            // A vector refresh is not a content change — leave updatedAt alone.
            timestamps: false,
          },
        })),
        { ordered: false }
      );
      summary.embedded += batch.length;
    } catch (err) {
      summary.failed += batch.length;
      console.warn(`[embedding] Writing ${batch.length} vector(s) failed: ${(err as Error)?.message ?? err}`);
    }
  }

  console.log(
    `[embedding] Embedded ${summary.embedded}, failed ${summary.failed}` +
      (summary.halted ? " (halted early)" : "")
  );
  return summary;
}
