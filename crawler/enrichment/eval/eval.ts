/**
 * Retrieval evaluation for offer search strategies — keyword vs. vector vs.
 * hybrid (reciprocal-rank fusion), reported as recall@5 over a labelled query
 * set (`semanticQueries.json`).
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 0, AC2)
 *
 * Everything here is pure / dependency-injected so it runs on a fixture corpus
 * in unit tests. The CLI (`runEval.ts`) plugs in a real corpus snapshot and a
 * real embedding function.
 *
 * The keyword strategy is an in-process BM25 over the same fields the Atlas
 * `$search` index covers (spec 013). It approximates — not reproduces — Atlas
 * Lucene scoring, which is fine for comparing strategies against each other.
 */
import { fuseRankedIds, DEFAULT_RRF_K } from "../../../src/lib/search/hybrid";

export interface EvalOffer {
  _id: string;
  bank: string;
  bankDisplayName?: string;
  merchant: string;
  title: string;
  description?: string;
  discountLabel?: string;
  category: string;
  semanticSummary?: string;
}

export interface ExpectedMatch {
  merchant: string;
  bank: string;
}

export interface EvalQuery {
  id: string;
  query: string;
  lang: "en" | "si" | "ta";
  expected: ExpectedMatch[];
}

export type Strategy = "keyword" | "vector" | "hybrid";
export const STRATEGIES: readonly Strategy[] = ["keyword", "vector", "hybrid"];

/** Embeds a batch of texts. `kind` lets providers pick a query vs. document task type. */
export type EmbedFn = (texts: string[], kind: "query" | "document") => Promise<number[][]>;

/** Max description characters folded into the embedding input (keeps inputs well under model token limits). */
export const EMBEDDING_DESCRIPTION_CHARS = 1000;

/**
 * The text embedded for one offer (Architecture Decision: composed fields, not
 * `semanticSummary` alone — deterministic, available for every offer, and
 * hashable for change detection in Stage 1).
 */
export function buildEmbeddingInput(offer: EvalOffer): string {
  const description = offer.description?.slice(0, EMBEDDING_DESCRIPTION_CHARS).trim();
  return [
    offer.title,
    `Merchant: ${offer.merchant}`,
    `Category: ${offer.category}`,
    offer.discountLabel ? `Discount: ${offer.discountLabel}` : "",
    `Bank: ${offer.bankDisplayName ?? offer.bank}`,
    description ? description : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Lowercase alphanumeric tokens; Unicode letters (Sinhala/Tamil) are kept. */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** Collapses a name to lowercase letters/digits only, so "Foot Rub" ≡ "Footrub". */
export function compactName(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join("");
}

export function matchesExpected(offer: EvalOffer, expected: ExpectedMatch): boolean {
  if (offer.bank !== expected.bank) return false;
  const want = compactName(expected.merchant);
  if (!want) return false;
  return compactName(offer.merchant).includes(want) || compactName(offer.title).includes(want);
}

/** BM25 ranking (k1 = 1.2, b = 0.75). Offers with a zero score are omitted. */
export function keywordRank(query: string, offers: readonly EvalOffer[]): string[] {
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0 || offers.length === 0) return [];

  const docs = offers.map((o) => tokenize(buildEmbeddingInput(o)));
  const avgLen = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;
  const docFreq = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc)) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const n = docs.length;
  const scored = offers.map((offer, i) => {
    const doc = docs[i];
    const tf = new Map<string, number>();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * doc.length) / avgLen));
    }
    return { id: offer._id, score, index: i };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b2) => b2.score - a.score || a.index - b2.index)
    .map((s) => s.id);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new RangeError(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Nearest neighbours by cosine similarity, best first (stable on ties). */
export function vectorRank(
  queryVector: readonly number[],
  offerVectors: ReadonlyMap<string, readonly number[]>,
  limit?: number
): string[] {
  const ranked = [...offerVectors.entries()]
    .map(([id, v], index) => ({ id, score: cosineSimilarity(queryVector, v), index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((r) => r.id);
  return limit === undefined ? ranked : ranked.slice(0, limit);
}

/**
 * recall@k for one query: share of the query's *present* expected labels
 * (those matching at least one offer in the corpus) that are matched by an
 * offer in the top-k. Returns `null` when no expected label is present —
 * offers rotate, so such a query is skipped rather than scored 0.
 */
export function recallAtK(
  rankedIds: readonly string[],
  offersById: ReadonlyMap<string, EvalOffer>,
  expected: readonly ExpectedMatch[],
  corpus: readonly EvalOffer[],
  k = 5
): number | null {
  const present = expected.filter((e) => corpus.some((o) => matchesExpected(o, e)));
  if (present.length === 0) return null;
  const top = rankedIds
    .slice(0, k)
    .map((id) => offersById.get(id))
    .filter((o): o is EvalOffer => o !== undefined);
  const hit = present.filter((e) => top.some((o) => matchesExpected(o, e))).length;
  return hit / present.length;
}

export interface QueryResult {
  id: string;
  query: string;
  lang: EvalQuery["lang"];
  recall: Record<Strategy, number>;
}

export interface EvalReport {
  k: number;
  rrfK: number;
  evaluated: number;
  skipped: string[];
  meanRecall: Record<Strategy, number>;
  perQuery: QueryResult[];
}

export interface EvaluateOptions {
  offers: readonly EvalOffer[];
  queries: readonly EvalQuery[];
  /** Omit to run keyword-only (vector and hybrid are then reported as NaN). */
  embed?: EmbedFn;
  k?: number;
  rrfK?: number;
  /** Candidate depth per list before fusion. */
  candidates?: number;
}

export async function evaluate({
  offers,
  queries,
  embed,
  k = 5,
  rrfK = DEFAULT_RRF_K,
  candidates = 50,
}: EvaluateOptions): Promise<EvalReport> {
  const offersById = new Map(offers.map((o) => [o._id, o]));

  let offerVectors: Map<string, number[]> | undefined;
  let queryVectors: number[][] | undefined;
  if (embed) {
    const docVecs = await embed(offers.map(buildEmbeddingInput), "document");
    offerVectors = new Map(offers.map((o, i) => [o._id, docVecs[i]]));
    queryVectors = await embed(
      queries.map((q) => q.query),
      "query"
    );
  }

  const perQuery: QueryResult[] = [];
  const skipped: string[] = [];

  queries.forEach((q, i) => {
    const keyword = keywordRank(q.query, offers).slice(0, candidates);
    const vector =
      offerVectors && queryVectors ? vectorRank(queryVectors[i], offerVectors, candidates) : [];
    const hybrid = offerVectors ? fuseRankedIds([keyword, vector], candidates, rrfK) : [];

    const kw = recallAtK(keyword, offersById, q.expected, offers, k);
    if (kw === null) {
      skipped.push(q.id);
      return;
    }
    perQuery.push({
      id: q.id,
      query: q.query,
      lang: q.lang,
      recall: {
        keyword: kw,
        vector: offerVectors ? (recallAtK(vector, offersById, q.expected, offers, k) ?? 0) : Number.NaN,
        hybrid: offerVectors ? (recallAtK(hybrid, offersById, q.expected, offers, k) ?? 0) : Number.NaN,
      },
    });
  });

  const mean = (s: Strategy) =>
    perQuery.length === 0 ? Number.NaN : perQuery.reduce((sum, r) => sum + r.recall[s], 0) / perQuery.length;

  return {
    k,
    rrfK,
    evaluated: perQuery.length,
    skipped,
    meanRecall: { keyword: mean("keyword"), vector: mean("vector"), hybrid: mean("hybrid") },
    perQuery,
  };
}

/** Human-readable report, one line per strategy plus per-query detail. */
export function formatReport(report: EvalReport): string {
  const pct = (n: number) => (Number.isNaN(n) ? "n/a" : `${(n * 100).toFixed(1)}%`);
  const lines = [
    `recall@${report.k} over ${report.evaluated} queries (RRF k=${report.rrfK}; skipped ${report.skipped.length}: ${report.skipped.join(", ") || "none"})`,
    ...STRATEGIES.map((s) => `  ${s.padEnd(8)} ${pct(report.meanRecall[s])}`),
    "",
    "per query (keyword / vector / hybrid):",
    ...report.perQuery.map(
      (r) =>
        `  ${r.id.padEnd(28)} [${r.lang}] ${pct(r.recall.keyword)} / ${pct(r.recall.vector)} / ${pct(r.recall.hybrid)}  ${r.query}`
    ),
  ];
  return lines.join("\n");
}
