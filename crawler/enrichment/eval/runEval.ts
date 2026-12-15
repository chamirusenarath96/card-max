/**
 * CLI: recall@5 for keyword / vector / hybrid search over a corpus snapshot.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 0, AC2)
 *
 *   npx tsx crawler/enrichment/eval/runEval.ts --corpus offers.json
 *
 * `--corpus` is a JSON file holding either an offer array or a
 * `GET /api/offers` response page (`{ data: [...] }`), or several pages
 * concatenated into one array. With `GEMINI_API_KEY` set, vectors come from the
 * embedding model chosen in the spec's Architecture Decision; without it, only
 * the keyword strategy is scored. Read-only: nothing is written to the DB.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import { evaluate, formatReport, type EmbedFn, type EvalOffer, type EvalQuery } from "./eval";
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMS,
  EMBEDDING_PROVIDER_MODEL,
} from "../../../src/lib/ai/embeddingProfile";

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

export function parseArgs(argv: readonly string[]): { corpus?: string } {
  const i = argv.indexOf("--corpus");
  return i >= 0 && argv[i + 1] ? { corpus: argv[i + 1] } : {};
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

async function main(): Promise<void> {
  const { corpus } = parseArgs(process.argv.slice(2));
  if (!corpus) {
    console.error("Usage: tsx crawler/enrichment/eval/runEval.ts --corpus <offers.json>");
    process.exit(1);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const queries = loadQueries(JSON.parse(readFileSync(resolve(here, "semanticQueries.json"), "utf8")));
  const offers = loadCorpus(JSON.parse(readFileSync(resolve(corpus), "utf8")));
  const apiKey = process.env.GEMINI_API_KEY;
  const embed = apiKey ? createGeminiEmbedFn(new GoogleGenAI({ apiKey })) : undefined;
  if (!embed) console.warn("GEMINI_API_KEY not set — scoring the keyword strategy only.");

  const report = await evaluate({ offers, queries, embed });
  console.log(`corpus: ${offers.length} offers, ${queries.length} queries`);
  console.log(formatReport(report));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
