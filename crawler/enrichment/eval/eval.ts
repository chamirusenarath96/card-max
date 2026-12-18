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
import { fuseRankedIds, HYBRID_FUSION } from "../../../src/lib/search/hybrid";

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

// The composed embedding input lives in the shared module so the eval, the
// Stage 1 enrichment step and (later) query-time code embed the same text.
export {
  buildEmbeddingInput,
  EMBEDDING_DESCRIPTION_CHARS,
} from "../../../src/lib/ai/embeddingInput";
import { buildEmbeddingInput } from "../../../src/lib/ai/embeddingInput";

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
  limit?: number,
  minCosine?: number
): string[] {
  const ranked = [...offerVectors.entries()]
    .map(([id, v], index) => ({ id, score: cosineSimilarity(queryVector, v), index }))
    .filter((r) => minCosine === undefined || r.score >= minCosine)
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

/**
 * Reciprocal rank (MRR@k contribution) for one query: 1 / rank of the first
 * top-k offer that matches any *present* expected label, 0 when none does,
 * `null` when no expected label is present in the corpus (AC18).
 */
export function reciprocalRankAtK(
  rankedIds: readonly string[],
  offersById: ReadonlyMap<string, EvalOffer>,
  expected: readonly ExpectedMatch[],
  corpus: readonly EvalOffer[],
  k = 10
): number | null {
  const present = expected.filter((e) => corpus.some((o) => matchesExpected(o, e)));
  if (present.length === 0) return null;
  const top = rankedIds.slice(0, k);
  for (let i = 0; i < top.length; i++) {
    const offer = offersById.get(top[i]);
    if (offer && present.some((e) => matchesExpected(offer, e))) return 1 / (i + 1);
  }
  return 0;
}

export interface QueryResult {
  id: string;
  query: string;
  lang: EvalQuery["lang"];
  recall: Record<Strategy, number>;
  /** Reciprocal rank within the top `mrrK` (AC18). */
  rr: Record<Strategy, number>;
}

export interface EvalReport {
  k: number;
  rrfK: number;
  evaluated: number;
  skipped: string[];
  meanRecall: Record<Strategy, number>;
  /** Depth for MRR (AC18: MRR@10). */
  mrrK: number;
  meanMrr: Record<Strategy, number>;
  perQuery: QueryResult[];
}

export interface EvaluateOptions {
  offers: readonly EvalOffer[];
  queries: readonly EvalQuery[];
  /** Omit to run keyword-only (vector and hybrid are then reported as NaN). */
  embed?: EmbedFn;
  k?: number;
  rrfK?: number;
  /** Candidate depth per list before fusion (vector list; keyword list unless `keywordCandidates`). */
  candidates?: number;
  /** Keyword hits fed into fusion (default `HYBRID_FUSION.keywordCandidates`). */
  keywordCandidates?: number;
  /** Weight of the vector list in RRF, keyword = 1 (default `HYBRID_FUSION.vectorWeight`). */
  vectorWeight?: number;
  /** MRR depth (default 10). */
  mrrK?: number;
  /**
   * Precomputed offer vectors (e.g. read from Atlas, Stage 4 CI gate). When
   * given, only the queries are embedded with `embed`.
   */
  offerVectors?: ReadonlyMap<string, readonly number[]>;
  /**
   * Drop vector hits below this Atlas-scale cosine score ((1 + cos) / 2),
   * mirroring `MIN_VECTOR_SCORE` in production (AC16). Omit to keep all.
   */
  minVectorScore?: number;
}

export async function evaluate({
  offers,
  queries,
  embed,
  k = 5,
  rrfK = HYBRID_FUSION.rrfK,
  candidates = HYBRID_FUSION.vectorCandidates,
  keywordCandidates = HYBRID_FUSION.keywordCandidates,
  vectorWeight = HYBRID_FUSION.vectorWeight,
  mrrK = 10,
  offerVectors: precomputed,
  minVectorScore,
}: EvaluateOptions): Promise<EvalReport> {
  const offersById = new Map(offers.map((o) => [o._id, o]));

  let offerVectors: ReadonlyMap<string, readonly number[]> | undefined;
  let queryVectors: number[][] | undefined;
  if (embed) {
    if (precomputed) {
      offerVectors = precomputed;
    } else {
      const docVecs = await embed(offers.map(buildEmbeddingInput), "document");
      offerVectors = new Map(offers.map((o, i) => [o._id, docVecs[i]]));
    }
    queryVectors = await embed(
      queries.map((q) => q.query),
      "query"
    );
  }

  const perQuery: QueryResult[] = [];
  const skipped: string[] = [];

  queries.forEach((q, i) => {
    const keyword = keywordRank(q.query, offers).slice(0, candidates);
    const minCosine = minVectorScore === undefined ? undefined : 2 * minVectorScore - 1;
    const vector =
      offerVectors && queryVectors
        ? vectorRank(queryVectors[i], offerVectors, candidates, minCosine)
        : [];
    const hybrid = offerVectors
      ? fuseRankedIds([keyword.slice(0, keywordCandidates), vector], candidates, rrfK, [1, vectorWeight])
      : [];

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
      rr: {
        keyword: reciprocalRankAtK(keyword, offersById, q.expected, offers, mrrK) ?? 0,
        vector: offerVectors ? (reciprocalRankAtK(vector, offersById, q.expected, offers, mrrK) ?? 0) : Number.NaN,
        hybrid: offerVectors ? (reciprocalRankAtK(hybrid, offersById, q.expected, offers, mrrK) ?? 0) : Number.NaN,
      },
    });
  });

  const mean = (s: Strategy) =>
    perQuery.length === 0 ? Number.NaN : perQuery.reduce((sum, r) => sum + r.recall[s], 0) / perQuery.length;
  const meanRr = (s: Strategy) =>
    perQuery.length === 0 ? Number.NaN : perQuery.reduce((sum, r) => sum + r.rr[s], 0) / perQuery.length;

  return {
    k,
    rrfK,
    evaluated: perQuery.length,
    skipped,
    meanRecall: { keyword: mean("keyword"), vector: mean("vector"), hybrid: mean("hybrid") },
    mrrK,
    meanMrr: { keyword: meanRr("keyword"), vector: meanRr("vector"), hybrid: meanRr("hybrid") },
    perQuery,
  };
}

/** Human-readable report, one line per strategy plus per-query detail. */
export function formatReport(report: EvalReport): string {
  const pct = (n: number) => (Number.isNaN(n) ? "n/a" : `${(n * 100).toFixed(1)}%`);
  const fmt = (n: number) => (Number.isNaN(n) ? "n/a" : n.toFixed(3));
  const lines = [
    `recall@${report.k} over ${report.evaluated} queries (RRF k=${report.rrfK}; skipped ${report.skipped.length}: ${report.skipped.join(", ") || "none"})`,
    ...STRATEGIES.map(
      (s) => `  ${s.padEnd(8)} ${pct(report.meanRecall[s])}   MRR@${report.mrrK} ${fmt(report.meanMrr[s])}`
    ),
    "",
    "per query (keyword / vector / hybrid):",
    ...report.perQuery.map(
      (r) =>
        `  ${r.id.padEnd(28)} [${r.lang}] ${pct(r.recall.keyword)} / ${pct(r.recall.vector)} / ${pct(r.recall.hybrid)}  ${r.query}`
    ),
  ];
  return lines.join("\n");
}

// ── Baseline + CI gate (AC18) ────────────────────────────────────────────────

/** Recorded eval numbers (`baseline.json`). `null` = not measured yet. */
export interface EvalBaseline {
  recordedAt: string;
  source: string;
  queries: number;
  recallAt5: Record<Strategy, number | null>;
  mrrAt10: Record<Strategy, number | null>;
}

/** AC18: CI fails when hybrid recall@5 drops more than this many points. */
export const MAX_HYBRID_RECALL_DROP_POINTS = 5;

export interface GateResult {
  status: "pass" | "fail" | "skipped";
  message: string;
}

const nullIfNaN = (n: number): number | null => (Number.isNaN(n) ? null : Math.round(n * 1000) / 1000);

/** Turns a report into a baseline record (for `--write-baseline`). */
export function toBaseline(report: EvalReport, source: string, recordedAt: string): EvalBaseline {
  const pick = (m: Record<Strategy, number>) => ({
    keyword: nullIfNaN(m.keyword),
    vector: nullIfNaN(m.vector),
    hybrid: nullIfNaN(m.hybrid),
  });
  return {
    recordedAt,
    source,
    queries: report.evaluated,
    recallAt5: pick(report.meanRecall),
    mrrAt10: pick(report.meanMrr),
  };
}

/**
 * AC18 gate: fails when hybrid recall@5 is more than
 * `MAX_HYBRID_RECALL_DROP_POINTS` points below the baseline. Skipped (not
 * failed) when either side has no hybrid number yet.
 */
export function checkBaseline(
  report: EvalReport,
  baseline: EvalBaseline,
  maxDropPoints = MAX_HYBRID_RECALL_DROP_POINTS
): GateResult {
  const base = baseline.recallAt5.hybrid;
  const now = report.meanRecall.hybrid;
  if (base === null) {
    return { status: "skipped", message: "no hybrid recall@5 baseline recorded yet — gate skipped" };
  }
  if (Number.isNaN(now)) {
    return { status: "skipped", message: "hybrid recall@5 not measured (no embeddings) — gate skipped" };
  }
  const dropPoints = (base - now) * 100;
  const summary = `hybrid recall@5 ${(now * 100).toFixed(1)}% vs baseline ${(base * 100).toFixed(1)}%`;
  return dropPoints > maxDropPoints
    ? { status: "fail", message: `${summary}: dropped ${dropPoints.toFixed(1)} points (limit ${maxDropPoints})` }
    : { status: "pass", message: summary };
}


// ── Vector score cut-off sweep (spec 087 AC16 tuning) ────────────────────────

/** Atlas `vectorSearchScore` cut-offs tried by `--sweep` (cosine = 2 × score − 1). */
export const DEFAULT_SWEEP_CUTOFFS: readonly number[] = [0.7, 0.75, 0.76, 0.77, 0.78, 0.79, 0.8, 0.82, 0.84];

export interface CutoffResult {
  /** Atlas-scale minimum score. */
  minScore: number;
  hybridRecall: number;
  hybridMrr: number;
  vectorRecall: number;
  /** Mean vector hits per query that survive the cut-off (of `candidates`). */
  meanKept: number;
  /** Relevant offers (matching an expected label) in the uncut top `candidates`, summed over queries. */
  relevantTotal: number;
  /** …of which survive the cut-off. */
  relevantKept: number;
}

/** Wraps an embedder so repeated calls with the same texts hit a cache. */
export function memoizeEmbed(embed: EmbedFn): EmbedFn {
  const cache = new Map<string, Promise<number[][]>>();
  return (texts, kind) => {
    const key = `${kind}\u0000${texts.join("\u0001")}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = embed(texts, kind);
      cache.set(key, hit);
    }
    return hit;
  };
}

/**
 * Scores each cut-off: hybrid recall@k / MRR, and how many vector hits — and
 * how many *relevant* vector hits — survive it. Recall@5 alone can't pick the
 * cut-off: the weak tail sits below rank 5, so it only shows up in `meanKept`.
 * Queries are embedded once.
 */
export async function sweepCutoffs(
  options: Omit<EvaluateOptions, "minVectorScore" | "embed"> & {
    embed: EmbedFn;
    cutoffs?: readonly number[];
  }
): Promise<CutoffResult[]> {
  const { cutoffs = DEFAULT_SWEEP_CUTOFFS, candidates = 50, ...rest } = options;
  const embed = memoizeEmbed(options.embed);
  const { offers, queries } = options;
  const offerVectors: ReadonlyMap<string, readonly number[]> =
    options.offerVectors ??
    new Map(
      await embed(offers.map(buildEmbeddingInput), "document").then((vecs) =>
        offers.map((o, i) => [o._id, vecs[i]] as const)
      )
    );
  const queryVectors = await embed(
    queries.map((q) => q.query),
    "query"
  );
  const offersById = new Map(offers.map((o) => [o._id, o]));
  const isRelevant = (id: string, q: EvalQuery) => {
    const o = offersById.get(id);
    return o !== undefined && q.expected.some((e) => matchesExpected(o, e));
  };
  const scored = queries.map((q, i) =>
    vectorRank(queryVectors[i], offerVectors, candidates).map((id) => ({
      cosine: cosineSimilarity(queryVectors[i], offerVectors.get(id) as readonly number[]),
      relevant: isRelevant(id, q),
    }))
  );
  const relevantTotal = scored.reduce((n, hits) => n + hits.filter((h) => h.relevant).length, 0);

  const results: CutoffResult[] = [];
  for (const minScore of cutoffs) {
    const minCosine = 2 * minScore - 1;
    const report = await evaluate({ ...rest, candidates, embed, offerVectors, minVectorScore: minScore });
    const kept = scored.map((hits) => hits.filter((h) => h.cosine >= minCosine));
    results.push({
      minScore,
      hybridRecall: report.meanRecall.hybrid,
      hybridMrr: report.meanMrr.hybrid,
      vectorRecall: report.meanRecall.vector,
      meanKept: queries.length === 0 ? 0 : kept.reduce((n, h) => n + h.length, 0) / queries.length,
      relevantTotal,
      relevantKept: kept.reduce((n, hits) => n + hits.filter((h) => h.relevant).length, 0),
    });
  }
  return results;
}

/** One line per cut-off, for the `--sweep` CLI. */
export function formatSweep(results: readonly CutoffResult[], candidates = 50): string {
  const pct = (n: number) => (Number.isNaN(n) ? "n/a" : `${(n * 100).toFixed(1)}%`);
  return [
    `min score  cosine  hybrid R@5  hybrid MRR  vector R@5  vector hits kept (of ${candidates})  relevant kept`,
    ...results.map(
      (r) =>
        `  ${r.minScore.toFixed(2)}     ${(2 * r.minScore - 1).toFixed(2)}    ${pct(r.hybridRecall).padStart(6)}      ${
          Number.isNaN(r.hybridMrr) ? "n/a" : r.hybridMrr.toFixed(3)
        }       ${pct(r.vectorRecall).padStart(6)}      ${r.meanKept.toFixed(1).padStart(5)}                    ${r.relevantKept}/${r.relevantTotal}`
    ),
  ].join("\n");
}

// ── Fusion sweep (spec 087 §4: weighted RRF tuning) ──────────────────────────

export interface FusionSetting {
  rrfK: number;
  vectorWeight: number;
  keywordCandidates: number;
}

export interface FusionResult extends FusionSetting {
  hybridRecall: number;
  hybridMrr: number;
}

/** Grid tried by `--sweep`; always includes the production setting. */
export const DEFAULT_FUSION_GRID: {
  rrfK: readonly number[];
  vectorWeight: readonly number[];
  keywordCandidates: readonly number[];
} = {
  rrfK: [10, 30, 60],
  vectorWeight: [1, 1.5, 2, 3],
  keywordCandidates: [10, 20, 50],
};

/**
 * Scores every fusion setting in the grid (plus production's), best first by
 * hybrid recall@k then MRR. Queries are embedded once.
 */
export async function sweepFusion(
  options: Omit<EvaluateOptions, "rrfK" | "vectorWeight" | "keywordCandidates" | "embed"> & {
    embed: EmbedFn;
    grid?: typeof DEFAULT_FUSION_GRID;
  }
): Promise<FusionResult[]> {
  const { grid = DEFAULT_FUSION_GRID, ...rest } = options;
  const embed = memoizeEmbed(options.embed);
  const settings: FusionSetting[] = [
    {
      rrfK: HYBRID_FUSION.rrfK,
      vectorWeight: HYBRID_FUSION.vectorWeight,
      keywordCandidates: HYBRID_FUSION.keywordCandidates,
    },
  ];
  for (const rrfK of grid.rrfK)
    for (const vectorWeight of grid.vectorWeight)
      for (const keywordCandidates of grid.keywordCandidates) {
        if (!settings.some((s) => s.rrfK === rrfK && s.vectorWeight === vectorWeight && s.keywordCandidates === keywordCandidates)) {
          settings.push({ rrfK, vectorWeight, keywordCandidates });
        }
      }
  const results: FusionResult[] = [];
  for (const setting of settings) {
    const report = await evaluate({ ...rest, ...setting, embed });
    results.push({ ...setting, hybridRecall: report.meanRecall.hybrid, hybridMrr: report.meanMrr.hybrid });
  }
  return results.sort((a, b) => b.hybridRecall - a.hybridRecall || b.hybridMrr - a.hybridMrr);
}

/** Top `top` settings plus the production row, for the `--sweep` CLI. */
export function formatFusionSweep(results: readonly FusionResult[], top = 15): string {
  const isProd = (r: FusionSetting) =>
    r.rrfK === HYBRID_FUSION.rrfK &&
    r.vectorWeight === HYBRID_FUSION.vectorWeight &&
    r.keywordCandidates === HYBRID_FUSION.keywordCandidates;
  const shown = results.slice(0, top);
  const prod = results.find(isProd);
  if (prod && !shown.includes(prod)) shown.push(prod);
  const pct = (n: number) => (Number.isNaN(n) ? "n/a" : `${(n * 100).toFixed(1)}%`);
  return [
    "RRF k  vector weight  keyword cands  hybrid R@5  hybrid MRR",
    ...shown.map(
      (r) =>
        `  ${String(r.rrfK).padStart(3)}      ${r.vectorWeight.toFixed(1).padStart(4)}          ${String(r.keywordCandidates).padStart(3)}        ${pct(r.hybridRecall).padStart(6)}      ${
          Number.isNaN(r.hybridMrr) ? "n/a" : r.hybridMrr.toFixed(3)
        }${isProd(r) ? "   ← production" : ""}`
    ),
  ].join("\n");
}
