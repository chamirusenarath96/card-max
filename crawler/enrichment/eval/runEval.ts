/**
 * CLI: recall@5 for keyword / vector / hybrid search over a corpus snapshot.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 0, AC2)
 *
 *   npx tsx crawler/enrichment/eval/runEval.ts --corpus offers.json
 *   npx tsx crawler/enrichment/eval/runEval.ts --from-db \
 *     [--baseline crawler/enrichment/eval/baseline.json] [--write-baseline out.json]
 *
 * `--from-db` (Stage 4, AC18) reads active offers *and their stored vectors*
 * from MongoDB (`MONGODB_URI`), so only the ~30 queries are embedded — cheap
 * enough for CI on the free tier. Vector hits below `MIN_VECTOR_SCORE` are
 * dropped, as in production. `--baseline` exits 1 when hybrid recall@5 drops
 * more than 5 points below the recorded baseline (`search-eval.yml`);
 * `--write-baseline` saves this run's numbers in the baseline format.
 * `--sweep` also prints hybrid recall / MRR and the number of surviving vector
 * hits for a range of `MIN_VECTOR_SCORE` cut-offs, then hybrid recall / MRR
 * for a grid of RRF k × vector weight × keyword depth (used to tune them).
 *
 * `--corpus` is a JSON file holding either an offer array or a
 * `GET /api/offers` response page (`{ data: [...] }`), or several pages
 * concatenated into one array. With `GEMINI_API_KEY` set, vectors come from the
 * embedding model chosen in the spec's Architecture Decision; without it, only
 * the keyword strategy is scored. Read-only: nothing is written to the DB.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import {
  checkBaseline,
  evaluate,
  formatReport,
  formatSweep,
  formatFusionSweep,
  sweepCutoffs,
  sweepFusion,
  toBaseline,
  type EmbedFn,
  type EvalBaseline,
  type EvalOffer,
  type EvalReport,
  type EvalQuery,
} from "./eval";
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  EMBEDDING_PROVIDER_MODEL,
} from "../../../src/lib/ai/embeddingProfile";
import { MIN_VECTOR_SCORE } from "../../../src/lib/search/vectorSearch";

/** Architecture Decision (spec 087): the pinned embedding profile (src/lib/ai/embeddingProfile.ts). */
export const EMBEDDING_MODEL = EMBEDDING_PROVIDER_MODEL;
export const EMBEDDING_DIMENSIONS = EMBEDDING_DIMS;
export const EMBED_BATCH_SIZE = EMBEDDING_BATCH_SIZE;

const ExpectedSchema = z.object({ merchant: z.string().min(1), bank: z.string().min(1) });
export const EvalQuerySchema = z.object({
  id: z.string().min(1),
  query: z.string().min(1),
  lang: z.enum(["en", "si", "ta"]),
  expected: z.array(ExpectedSchema).min(1),
});
export const QueryFileSchema = z.object({ queries: z.array(EvalQuerySchema).min(1) });

const EvalOfferSchema = z.object({
  _id: z.string().min(1),
  bank: z.string().min(1),
  bankDisplayName: z.string().optional(),
  merchant: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  discountLabel: z.string().optional(),
  category: z.string().min(1),
  semanticSummary: z.string().optional(),
});

export interface EvalArgs {
  corpus?: string;
  fromDb?: boolean;
  baseline?: string;
  writeBaseline?: string;
  sweep?: boolean;
}

export function parseArgs(argv: readonly string[]): EvalArgs {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
  };
  const args: EvalArgs = {};
  const corpus = value("--corpus");
  const baseline = value("--baseline");
  const writeBaseline = value("--write-baseline");
  if (corpus) args.corpus = corpus;
  if (argv.includes("--from-db")) args.fromDb = true;
  if (baseline) args.baseline = baseline;
  if (writeBaseline) args.writeBaseline = writeBaseline;
  if (argv.includes("--sweep")) args.sweep = true;
  return args;
}

const NullableScores = z.object({
  keyword: z.number().min(0).max(1).nullable(),
  vector: z.number().min(0).max(1).nullable(),
  hybrid: z.number().min(0).max(1).nullable(),
});
export const BaselineSchema = z.object({
  recordedAt: z.string().min(1),
  source: z.string(),
  queries: z.number().int().nonnegative(),
  recallAt5: NullableScores,
  mrrAt10: NullableScores,
});

export function loadBaseline(json: unknown): EvalBaseline {
  return BaselineSchema.parse(json);
}

/** A DB row: an eval offer plus its stored vector metadata (`select: false` vector read explicitly). */
export interface DbOfferRow {
  _id: unknown;
  embedding?: number[];
  embeddingModel?: string;
  embeddingDims?: number;
  [field: string]: unknown;
}

/**
 * Splits DB rows into the eval corpus and the current-profile vectors.
 * Vectors from another model/dimension are ignored (never compared).
 */
export function corpusFromDbRows(rows: readonly DbOfferRow[]): {
  offers: EvalOffer[];
  vectors: Map<string, number[]>;
} {
  const offers = loadCorpus(rows.map((r) => ({ ...r, _id: String(r._id) })));
  const valid = new Set(offers.map((o) => o._id));
  const vectors = new Map<string, number[]>();
  for (const row of rows) {
    const id = String(row._id);
    if (
      valid.has(id) &&
      row.embeddingModel === EMBEDDING_PROFILE_ID &&
      row.embeddingDims === EMBEDDING_DIMS &&
      Array.isArray(row.embedding) &&
      row.embedding.length === EMBEDDING_DIMS
    ) {
      vectors.set(id, row.embedding);
    }
  }
  return { offers, vectors };
}

/**
 * Runs the eval; if embedding fails (e.g. the free-tier daily quota is spent
 * by the embedding job), re-runs keyword-only so the gate is *skipped* rather
 * than failed — an unavailable provider is not a recall regression.
 */
export async function evaluateWithFallback(
  options: Parameters<typeof evaluate>[0]
): Promise<{ report: EvalReport; embedError?: string }> {
  if (!options.embed) return { report: await evaluate(options) };
  try {
    return { report: await evaluate(options) };
  } catch (err) {
    const embedError = (err as Error)?.message ?? String(err);
    const { embed: _unused, ...keywordOnly } = options;
    void _unused;
    return { report: await evaluate(keywordOnly), embedError };
  }
}

async function loadCorpusFromDb(): Promise<{ offers: EvalOffer[]; vectors: Map<string, number[]> }> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("--from-db needs MONGODB_URI");
  const { connectDb, disconnectDb } = await import("../../utils/db");
  const { OfferModel } = await import("../../../src/lib/models/offer.model");
  await connectDb(uri);
  try {
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rows = await OfferModel.find({ isExpired: false, validUntil: { $gte: today } })
      .select(
        "+embedding bank bankDisplayName merchant title description discountLabel category embeddingModel embeddingDims"
      )
      .lean<DbOfferRow[]>();
    return corpusFromDbRows(rows);
  } finally {
    await disconnectDb();
  }
}

export function loadQueries(json: unknown): EvalQuery[] {
  return QueryFileSchema.parse(json).queries;
}

/** Accepts an offer array or an `{ data: [...] }` API page; skips invalid rows. */
export function loadCorpus(json: unknown): EvalOffer[] {
  const rows: unknown[] = Array.isArray(json)
    ? json
    : json && typeof json === "object" && Array.isArray((json as { data?: unknown }).data)
      ? (json as { data: unknown[] }).data
      : [];
  return rows.flatMap((row) => {
    const parsed = EvalOfferSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

interface EmbedClient {
  models: {
    embedContent(params: {
      model: string;
      contents: string[];
      config?: { taskType?: string; outputDimensionality?: number };
    }): Promise<{ embeddings?: { values?: number[] }[] }>;
  };
}

export function createGeminiEmbedFn(client: EmbedClient): EmbedFn {
  return async (texts, kind) => {
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
      const res = await client.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: batch,
        config: {
          taskType: kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
          outputDimensionality: EMBEDDING_DIMENSIONS,
        },
      });
      const vectors = (res.embeddings ?? []).map((e) => e.values ?? []);
      if (vectors.length !== batch.length || vectors.some((v) => v.length !== EMBEDDING_DIMENSIONS)) {
        throw new Error(
          `Embedding response mismatch: expected ${batch.length} × ${EMBEDDING_DIMENSIONS}, got ${vectors.length} vectors`
        );
      }
      out.push(...vectors);
    }
    return out;
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.corpus && !args.fromDb) {
    console.error(
      "Usage: tsx crawler/enrichment/eval/runEval.ts (--corpus <offers.json> | --from-db) [--baseline <file>] [--write-baseline <file>] [--sweep]"
    );
    return 1;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const queries = loadQueries(JSON.parse(readFileSync(resolve(here, "semanticQueries.json"), "utf8")));
  const apiKey = process.env.GEMINI_API_KEY;
  const embed = apiKey ? createGeminiEmbedFn(new GoogleGenAI({ apiKey })) : undefined;
  if (!embed) console.warn("GEMINI_API_KEY not set — scoring the keyword strategy only.");

  let offers: EvalOffer[];
  let offerVectors: Map<string, number[]> | undefined;
  let source: string;
  if (args.fromDb) {
    const db = await loadCorpusFromDb();
    offers = db.offers;
    offerVectors = db.vectors;
    source = `MongoDB: ${offers.length} active offers, ${db.vectors.size} with current-profile vectors`;
  } else {
    offers = loadCorpus(JSON.parse(readFileSync(resolve(args.corpus as string), "utf8")));
    source = `corpus file: ${offers.length} offers`;
  }

  const { report, embedError } = await evaluateWithFallback({
    offers,
    queries,
    embed,
    offerVectors,
    minVectorScore: args.fromDb ? MIN_VECTOR_SCORE : undefined,
  });
  if (embedError) {
    console.warn(`Embedding failed — scored the keyword strategy only: ${embedError.slice(0, 300)}`);
  }
  console.log(`${source}; ${queries.length} queries`);
  console.log(formatReport(report));

  if (args.sweep && embed && !embedError) {
    const sweep = await sweepCutoffs({ offers, queries, embed, offerVectors });
    console.log("\nvector score cut-off sweep:");
    console.log(formatSweep(sweep));
    const fusion = await sweepFusion({ offers, queries, embed, offerVectors, minVectorScore: args.fromDb ? MIN_VECTOR_SCORE : undefined });
    console.log("\nfusion sweep (best first):");
    console.log(formatFusionSweep(fusion));
  }

  if (args.writeBaseline) {
    const record = toBaseline(report, source, new Date().toISOString().slice(0, 10));
    writeFileSync(resolve(args.writeBaseline), JSON.stringify(record, null, 2) + "\n");
    console.log(`wrote ${args.writeBaseline}`);
  }

  if (args.baseline) {
    const baseline = loadBaseline(JSON.parse(readFileSync(resolve(args.baseline), "utf8")));
    const gate = checkBaseline(report, baseline);
    console.log(`[eval gate] ${gate.status}: ${gate.message}`);
    if (gate.status === "fail") return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
