/**
 * Offer embedding job: paced embedding calls first, DB upsert after.
 * Calls go through Vercel AI Gateway when configured (spec 100 embeddings
 * slice), otherwise the direct Gemini API paced to its free tier.
 * Specs: specs/features/101-offer-embedding-job.md (AC2–AC6)
 *        specs/features/087-offer-embeddings-semantic-search-rag.md (AC3, AC13, AC17)
 *
 * Run by its own workflow (`.github/workflows/embed.yml` → `embedRun.ts`),
 * not by enrichment. Each run covers every non-expired offer whose vector is
 * missing or stale (model, dims, input version or input-text hash changed), so
 * the same job handles the backfill and each day's new or changed offers.
 * Changed offers (vector present, input hash differs) go first, so outdated
 * vectors are replaced before the never-embedded backlog is worked through.
 *
 * Phase 1 (embed): calls the provider in batches of `min(100, rpm)` and never
 * sends more than `requestsPerMinute` texts in any rolling 60 s window, or more
 * than `maxPerRun` texts in one run. Vectors are kept in memory.
 *   - per-minute 429 → wait the provider's retry delay, retry the same batch
 *     (up to MAX_CONSECUTIVE_QUOTA_RETRIES times in a row)
 *   - per-day 429, too many 429s in a row, or a missing key → halt phase 1
 *   - any other provider error / bad response → skip that batch, carry on
 * Phase 2 (upsert): writes everything phase 1 collected, even after a halt or
 * an unexpected throw, in bulkWrite chunks of ≤ 100.
 */
import { OfferModel } from "../../src/lib/models/offer.model";
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  EmbeddingError,
  embedDocuments,
  selectEmbeddingTransportKind,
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

/** Direct Gemini free tier allows 100 embed requests/min (each text counts); stay below it. */
export const DEFAULT_REQUESTS_PER_MINUTE = 80;
/** Direct Gemini free tier allows ~1,000 embed requests/day; leave headroom for query embeddings. */
export const DEFAULT_MAX_PER_RUN = 900;
/**
 * AI Gateway (paid from credits, spec 100 embeddings slice): no free-tier
 * window, so pace only lightly. The per-run cap bounds the worst-case spend
 * (5,000 × ~300 tokens × $0.15/M ≈ $0.23 per run), and the team budget cap
 * is the hard ceiling.
 */
export const GATEWAY_REQUESTS_PER_MINUTE = 1000;
export const GATEWAY_MAX_PER_RUN = 5000;
/** Per-minute 429s in a row on the same batch before we give up for this run. */
export const MAX_CONSECUTIVE_QUOTA_RETRIES = 3;
/** Wait used when a 429 does not say how long to wait. */
export const DEFAULT_QUOTA_WAIT_MS = 60_000;
/** Safety margin added to the provider's retry delay. */
export const QUOTA_WAIT_BUFFER_MS = 1_000;
/** Max vectors per bulkWrite in the upsert phase. */
export const UPSERT_CHUNK_SIZE = 100;
const WINDOW_MS = 60_000;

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
  /** `changed`: has a vector whose input no longer matches; `new`: never embedded. */
  kind: "changed" | "new";
}

interface EmbeddedOffer {
  pending: PendingEmbed;
  vector: number[];
}

export interface EmbeddingRunSummary {
  /** Non-expired offers inspected. */
  candidates: number;
  /** Offers whose vector was missing or stale. */
  stale: number;
  /** Vectors written to the DB this run. */
  embedded: number;
  /** Stale offers attempted (or left after a halt) but not written: skipped batch, write error, or halted. */
  failed: number;
  /** Stale offers over the per-run cap — left for the next run, not attempted. */
  deferred: number;
  /** True when a per-day 429, repeated 429s or a missing key stopped the embed phase early. */
  halted: boolean;
  /** Per-minute 429s that were waited out and retried. */
  quotaRetries: number;
}

export interface RunEmbeddingOptions {
  /** Injected in tests; defaults to the profile's Gemini transport. */
  transport?: EmbeddingTransport;
  /** Wall clock for `embeddedAt`. */
  now?: () => Date;
  /** Monotonic-ish clock in ms for pacing (tests inject a fake clock). */
  clock?: () => number;
  /** Sleep used for pacing and 429 waits (tests inject a fake). */
  sleep?: (ms: number) => Promise<void>;
  /** Max texts per rolling minute. Default: env EMBED_REQUESTS_PER_MINUTE, else 1000 via gateway / 80 direct. */
  requestsPerMinute?: number;
  /** Max texts per run. Default: env EMBED_MAX_PER_RUN, else 5000 via gateway / 900 direct. */
  maxPerRun?: number;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Stale offers in the order they get embedded (spec 101 AC9): offers that
 * already have a vector whose input changed come first, because that vector
 * is being served with outdated text; never-embedded offers (new offers and
 * the backlog) follow. Order within each group is kept.
 */
export function selectStaleOffers(docs: readonly CandidateDoc[]): PendingEmbed[] {
  const pending = docs.flatMap((doc): PendingEmbed[] => {
    const text = buildEmbeddingInput(doc);
    const hash = hashEmbeddingInput(text);
    if (!isEmbeddingStale(doc, hash)) return [];
    const kind = doc.embeddingInputHash ? "changed" : "new";
    return [{ id: String(doc._id), label: `[${doc.bank}] ${doc.merchant} — "${doc.title}"`, text, hash, kind }];
  });
  return [...pending.filter((p) => p.kind === "changed"), ...pending.filter((p) => p.kind === "new")];
}

/**
 * Rolling-window limiter: before sending `count` texts, waits until the texts
 * sent in the last 60 s plus `count` fit inside `limit`.
 */
class MinuteWindow {
  private sent: { at: number; count: number }[] = [];

  constructor(
    private readonly limit: number,
    private readonly clock: () => number,
    private readonly sleep: (ms: number) => Promise<void>
  ) {}

  async reserve(count: number): Promise<void> {
    for (;;) {
      const now = this.clock();
      this.sent = this.sent.filter((s) => now - s.at < WINDOW_MS);
      const used = this.sent.reduce((n, s) => n + s.count, 0);
      if (used + count <= this.limit || this.sent.length === 0) {
        this.sent.push({ at: now, count });
        return;
      }
      // Wait until the oldest entry leaves the window, then re-check.
      await this.sleep(this.sent[0].at + WINDOW_MS - now);
    }
  }
}

/** Phase 1: embed in paced batches; returns the vectors and updates `summary`. */
async function embedPhase(
  pending: PendingEmbed[],
  summary: EmbeddingRunSummary,
  collected: EmbeddedOffer[],
  opts: Required<Pick<RunEmbeddingOptions, "clock" | "sleep" | "requestsPerMinute">> & {
    transport?: EmbeddingTransport;
  }
): Promise<void> {
  const batchSize = Math.min(EMBEDDING_BATCH_SIZE, opts.requestsPerMinute);
  const window = new MinuteWindow(opts.requestsPerMinute, opts.clock, opts.sleep);

  let start = 0;
  let quotaStreak = 0;
  while (start < pending.length) {
    const batch = pending.slice(start, start + batchSize);
    await window.reserve(batch.length);

    let vectors: number[][];
    try {
      // `undefined` → the profile's default (Gemini) transport.
      vectors = await embedDocuments(
        batch.map((p) => p.text),
        opts.transport
      );
    } catch (err) {
      const e = err instanceof EmbeddingError ? err : undefined;
      const code = e?.code ?? "provider";
      const message = (err as Error)?.message ?? String(err);

      if (code === "config") {
        summary.halted = true;
        summary.failed += pending.length - start;
        console.warn(`[embedding] Not configured (${message}) — stopping.`);
        return;
      }

      if (code === "quota") {
        const daily = e?.quotaScope === "day";
        if (daily || quotaStreak >= MAX_CONSECUTIVE_QUOTA_RETRIES) {
          summary.halted = true;
          summary.failed += pending.length - start;
          console.warn(
            `[embedding] ${daily ? "Daily quota exhausted" : `${quotaStreak + 1} rate-limit errors in a row`} — ` +
              `stopping; ${pending.length - start} offer(s) stay stale for the next run.`
          );
          return;
        }
        quotaStreak++;
        summary.quotaRetries++;
        const waitMs = (e?.retryAfterMs ?? DEFAULT_QUOTA_WAIT_MS - QUOTA_WAIT_BUFFER_MS) + QUOTA_WAIT_BUFFER_MS;
        console.warn(
          `[embedding] Per-minute rate limit hit — waiting ${Math.round(waitMs / 1000)}s, ` +
            `then retrying (${quotaStreak}/${MAX_CONSECUTIVE_QUOTA_RETRIES}).`
        );
        await opts.sleep(waitMs);
        continue; // same batch
      }

      quotaStreak = 0;
      summary.failed += batch.length;
      console.warn(
        `[embedding] Batch of ${batch.length} failed (${code}: ${message}) — skipping it, ` +
          `first offer: ${batch[0].label}`
      );
      start += batch.length;
      continue;
    }

    quotaStreak = 0;
    batch.forEach((p, i) => collected.push({ pending: p, vector: vectors[i] }));
    start += batch.length;
    console.log(`[embedding] Embedded ${start}/${pending.length}`);
  }
}

/** Phase 2: write every collected vector, in chunks; a failed chunk doesn't stop the rest. */
async function upsertPhase(collected: EmbeddedOffer[], summary: EmbeddingRunSummary, embeddedAt: Date): Promise<void> {
  for (let start = 0; start < collected.length; start += UPSERT_CHUNK_SIZE) {
    const chunk = collected.slice(start, start + UPSERT_CHUNK_SIZE);
    try {
      await OfferModel.bulkWrite(
        chunk.map(({ pending, vector }) => ({
          updateOne: {
            filter: { _id: pending.id },
            update: {
              $set: {
                embedding: vector,
                embeddingModel: EMBEDDING_PROFILE_ID,
                embeddingDims: EMBEDDING_DIMS,
                embeddingInputVersion: EMBEDDING_INPUT_VERSION,
                embeddingInputHash: pending.hash,
                embeddedAt,
              },
            },
            // A vector refresh is not a content change — leave updatedAt alone.
            timestamps: false,
          },
        })),
        { ordered: false }
      );
      summary.embedded += chunk.length;
    } catch (err) {
      summary.failed += chunk.length;
      console.warn(`[embedding] Writing ${chunk.length} vector(s) failed: ${(err as Error)?.message ?? err}`);
    }
  }
}

export async function runEmbedding(options: RunEmbeddingOptions = {}): Promise<EmbeddingRunSummary> {
  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const viaGateway = selectEmbeddingTransportKind() === "gateway";
  const requestsPerMinute =
    options.requestsPerMinute ??
    positiveIntFromEnv("EMBED_REQUESTS_PER_MINUTE", viaGateway ? GATEWAY_REQUESTS_PER_MINUTE : DEFAULT_REQUESTS_PER_MINUTE);
  const maxPerRun =
    options.maxPerRun ??
    positiveIntFromEnv("EMBED_MAX_PER_RUN", viaGateway ? GATEWAY_MAX_PER_RUN : DEFAULT_MAX_PER_RUN);

  const docs = (await OfferModel.find({ isExpired: { $ne: true } })
    .select(EMBEDDING_CANDIDATE_FIELDS)
    .lean()) as unknown as CandidateDoc[];

  const stale = selectStaleOffers(docs);
  const pending = stale.slice(0, maxPerRun);
  const summary: EmbeddingRunSummary = {
    candidates: docs.length,
    stale: stale.length,
    embedded: 0,
    failed: 0,
    deferred: stale.length - pending.length,
    halted: false,
    quotaRetries: 0,
  };
  const changed = stale.filter((p) => p.kind === "changed").length;
  console.log(
    `[embedding] ${stale.length} of ${docs.length} active offer(s) need (re-)embedding ` +
      `(${changed} changed first, ${stale.length - changed} never embedded); ` +
      `this run: ${pending.length} (cap ${maxPerRun}, ${requestsPerMinute}/min, ` +
      `${viaGateway ? "AI Gateway" : "direct Gemini"})`
  );

  const collected: EmbeddedOffer[] = [];
  try {
    await embedPhase(pending, summary, collected, { transport: options.transport, clock, sleep, requestsPerMinute });
  } finally {
    // Upsert whatever we have, even if the embed phase threw unexpectedly.
    if (collected.length > 0) {
      console.log(`[embedding] Upserting ${collected.length} vector(s)…`);
      await upsertPhase(collected, summary, now());
    }
  }

  console.log(
    `[embedding] Embedded ${summary.embedded}, failed ${summary.failed}, deferred ${summary.deferred}` +
      (summary.halted ? " (halted early)" : "")
  );
  return summary;
}
