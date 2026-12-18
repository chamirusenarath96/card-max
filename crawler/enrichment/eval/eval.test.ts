import { describe, it, expect, vi } from "vitest";
import {
  buildEmbeddingInput,
  tokenize,
  compactName,
  matchesExpected,
  keywordRank,
  cosineSimilarity,
  vectorRank,
  recallAtK,
  reciprocalRankAtK,
  checkBaseline,
  toBaseline,
  MAX_HYBRID_RECALL_DROP_POINTS,
  type EvalBaseline,
  type EvalReport,
  evaluate,
  formatReport,
  EMBEDDING_DESCRIPTION_CHARS,
  type EvalOffer,
  type EvalQuery,
  type EmbedFn,
  sweepCutoffs,
  memoizeEmbed,
  formatSweep,
  DEFAULT_SWEEP_CUTOFFS,
  sweepFusion,
  formatFusionSweep,
  DEFAULT_FUSION_GRID,
} from "./eval";
import { HYBRID_FUSION } from "../../../src/lib/search/hybrid";
import {
  parseArgs,
  loadQueries,
  loadCorpus,
  createGeminiEmbedFn,
  loadBaseline,
  corpusFromDbRows,
  evaluateWithFallback,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
} from "./runEval";
import queryFile from "./semanticQueries.json";
import baselineFile from "./baseline.json";
import { EMBEDDING_PROFILE_ID } from "../../../src/lib/ai/embeddingProfile";

const offer = (o: Partial<EvalOffer> & Pick<EvalOffer, "_id" | "merchant">): EvalOffer => ({
  bank: "hnb",
  title: `Offer at ${o.merchant}`,
  category: "other",
  ...o,
});

// Fixture corpus: 4 offers, hand-made 3-d "embeddings" keyed by concept.
const CORPUS: EvalOffer[] = [
  offer({ _id: "crab", merchant: "Ministry of Crab", bank: "commercial_bank", category: "dining", title: "Culinary indulgence at Ministry of Crab" }),
  offer({ _id: "keells", merchant: "Keells", bank: "nations_trust_bank", category: "groceries", title: "25% savings at Keells" }),
  offer({ _id: "gym", merchant: "Quantum Fitness", bank: "nations_trust_bank", category: "wellness", title: "20% savings" }),
  offer({ _id: "seafood-word", merchant: "Seafood Shack", bank: "hnb", category: "dining", title: "Seafood dinner deal" }),
];
const CONCEPT: Record<string, number[]> = {
  crab: [1, 0, 0],
  "seafood-word": [0.9, 0.1, 0],
  keells: [0, 1, 0],
  gym: [0, 0, 1],
};

const QUERIES: EvalQuery[] = [
  { id: "seafood", lang: "en", query: "seafood dinner", expected: [{ merchant: "Ministry of Crab", bank: "commercial_bank" }] },
  { id: "grocery", lang: "en", query: "weekly food shopping", expected: [{ merchant: "Keells", bank: "nations_trust_bank" }] },
  { id: "gone", lang: "en", query: "anything", expected: [{ merchant: "Closed Shop", bank: "hnb" }] },
];

// Fake embedder: documents → concept vector; queries → keyword-to-concept map.
const fakeEmbed: EmbedFn = async (texts, kind) =>
  texts.map((t) => {
    if (kind === "document") {
      const o = CORPUS.find((c) => buildEmbeddingInput(c) === t);
      return o ? CONCEPT[o._id] : [0, 0, 0];
    }
    if (/seafood/.test(t)) return [1, 0, 0];
    if (/food shopping/.test(t)) return [0, 1, 0];
    return [0, 0, 1];
  });

describe("eval helpers", () => {
  it("builds the embedding input from composed fields and truncates the description", () => {
    const text = buildEmbeddingInput(
      offer({ _id: "x", merchant: "M", bankDisplayName: "HNB", discountLabel: "10% off", description: "d".repeat(5000) })
    );
    expect(text).toContain("Merchant: M");
    expect(text).toContain("Category: other");
    expect(text).toContain("Discount: 10% off");
    expect(text).toContain("Bank: HNB");
    expect(text.match(/d+$/)?.[0].length).toBe(EMBEDDING_DESCRIPTION_CHARS);
  });

  it("tokenizes Latin and Sinhala/Tamil text", () => {
    expect(tokenize("Up to 25% OFF!")).toEqual(["up", "to", "25", "off"]);
    expect(tokenize("සුපිරි වෙළඳසැල්").length).toBe(2);
    expect(tokenize("நகைக் கடை").length).toBe(2);
  });

  it("matches expected labels by bank + compacted merchant or title", () => {
    expect(compactName("Foot Rub")).toBe("footrub");
    const o = offer({ _id: "f", merchant: "Footrub", bank: "nations_trust_bank" });
    expect(matchesExpected(o, { merchant: "Foot Rub", bank: "nations_trust_bank" })).toBe(true);
    expect(matchesExpected(o, { merchant: "Foot Rub", bank: "amex_ntb" })).toBe(false);
    const titled = offer({ _id: "t", merchant: "Long CTA", title: "Treats at Baskin Robbins", bank: "commercial_bank" });
    expect(matchesExpected(titled, { merchant: "Baskin Robbins", bank: "commercial_bank" })).toBe(true);
    expect(matchesExpected(o, { merchant: "!!", bank: "nations_trust_bank" })).toBe(false);
  });

  it("BM25 ranks literal matches and omits zero-score offers", () => {
    expect(keywordRank("seafood dinner", CORPUS)).toEqual(["seafood-word"]);
    expect(keywordRank("", CORPUS)).toEqual([]);
    expect(keywordRank("crab", [])).toEqual([]);
  });

  it("computes cosine similarity and rejects dimension mismatches", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(() => cosineSimilarity([1], [1, 2])).toThrow(RangeError);
  });

  it("ranks vectors by similarity with an optional limit", () => {
    const vecs = new Map(Object.entries(CONCEPT));
    expect(vectorRank([1, 0, 0], vecs, 2)).toEqual(["crab", "seafood-word"]);
    expect(vectorRank([0, 0, 1], vecs)[0]).toBe("gym");
  });

  it("recall@k counts present labels only and returns null when none are present", () => {
    const byId = new Map(CORPUS.map((o) => [o._id, o]));
    const expected = [
      { merchant: "Ministry of Crab", bank: "commercial_bank" },
      { merchant: "Keells", bank: "nations_trust_bank" },
      { merchant: "Not In Corpus", bank: "hnb" },
    ];
    expect(recallAtK(["crab", "gym"], byId, expected, CORPUS, 5)).toBe(0.5);
    expect(recallAtK(["gym", "crab"], byId, expected, CORPUS, 1)).toBe(0);
    expect(recallAtK(["crab"], byId, [{ merchant: "Gone", bank: "hnb" }], CORPUS)).toBeNull();
  });
});

describe("evaluate — recall@5 for three strategies on a fixture corpus (AC2)", () => {
  it("reports keyword, vector and hybrid recall and skips queries with no present labels", async () => {
    const report = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed });
    expect(report.k).toBe(5);
    // Defaults to the production fusion setting, so the eval scores what ships.
    expect(report.rrfK).toBe(HYBRID_FUSION.rrfK);
    expect(report.evaluated).toBe(2);
    expect(report.skipped).toEqual(["gone"]);
    // keyword finds neither Ministry of Crab (no literal "seafood") nor Keells (no literal "food shopping")
    expect(report.meanRecall.keyword).toBe(0);
    expect(report.meanRecall.vector).toBe(1);
    expect(report.meanRecall.hybrid).toBe(1);
    expect(report.meanRecall.hybrid).toBeGreaterThanOrEqual(report.meanRecall.keyword);
  });

  it("runs keyword-only when no embedder is given", async () => {
    const report = await evaluate({ offers: CORPUS, queries: QUERIES });
    expect(report.meanRecall.keyword).toBe(0);
    expect(Number.isNaN(report.meanRecall.vector)).toBe(true);
    expect(Number.isNaN(report.meanRecall.hybrid)).toBe(true);
    expect(formatReport(report)).toContain("vector   n/a");
  });

  it("formats a report with one line per strategy", async () => {
    const text = formatReport(await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed }));
    expect(text).toMatch(/recall@5 over 2 queries/);
    expect(text).toMatch(/keyword\s+0\.0%/);
    expect(text).toMatch(/vector\s+100\.0%/);
    expect(text).toMatch(/hybrid\s+100\.0%/);
    expect(text).toContain("skipped 1: gone");
  });

  it("reports NaN means for an empty evaluated set", async () => {
    const report = await evaluate({ offers: [], queries: QUERIES });
    expect(report.evaluated).toBe(0);
    expect(Number.isNaN(report.meanRecall.keyword)).toBe(true);
    expect(formatReport(report)).toContain("over 0 queries");
  });
});

describe("semanticQueries.json (AC2 + Sinhala/Tamil edge case)", () => {
  const queries = loadQueries(queryFile);

  it("has at least 20 labelled queries with unique ids", () => {
    expect(queries.length).toBeGreaterThanOrEqual(20);
    expect(new Set(queries.map((q) => q.id)).size).toBe(queries.length);
  });

  it("includes at least 2 Sinhala/Tamil queries", () => {
    expect(queries.filter((q) => q.lang !== "en").length).toBeGreaterThanOrEqual(2);
  });

  it("labels only known banks", () => {
    const banks = new Set(["commercial_bank", "sampath_bank", "hnb", "nations_trust_bank", "amex_ntb", "peoples_bank", "bank_of_ceylon"]);
    for (const q of queries) for (const e of q.expected) expect(banks.has(e.bank)).toBe(true);
  });

  it("rejects a malformed query file", () => {
    expect(() => loadQueries({ queries: [{ id: "x", query: "q", lang: "fr", expected: [] }] })).toThrow();
  });
});

describe("runEval CLI helpers", () => {
  it("parses --corpus", () => {
    expect(parseArgs(["--corpus", "a.json"])).toEqual({ corpus: "a.json" });
    expect(parseArgs(["--corpus"])).toEqual({});
    expect(parseArgs([])).toEqual({});
  });

  it("loads a corpus from an array or an API page, skipping invalid rows", () => {
    const row = { _id: "1", bank: "hnb", merchant: "M", title: "T", category: "dining" };
    expect(loadCorpus([row, { _id: "bad" }])).toHaveLength(1);
    expect(loadCorpus({ data: [row] })).toHaveLength(1);
    expect(loadCorpus("nope")).toEqual([]);
  });

  it("embeds in batches of 100 with query/document task types and the chosen dimension", async () => {
    const embedContent = vi.fn(async ({ contents }: { contents: string[] }) => ({
      embeddings: contents.map(() => ({ values: new Array(EMBEDDING_DIMENSIONS).fill(0.1) })),
    }));
    const embed = createGeminiEmbedFn({ models: { embedContent } });
    const vectors = await embed(new Array(150).fill("text"), "document");
    expect(vectors).toHaveLength(150);
    expect(embedContent).toHaveBeenCalledTimes(2);
    expect(embedContent.mock.calls[0][0]).toMatchObject({
      model: EMBEDDING_MODEL,
      config: { taskType: "RETRIEVAL_DOCUMENT", outputDimensionality: EMBEDDING_DIMENSIONS },
    });
    await embed(["q"], "query");
    expect(embedContent.mock.calls[2][0]).toMatchObject({ config: { taskType: "RETRIEVAL_QUERY" } });
  });

  it("throws when the provider returns the wrong number or size of vectors", async () => {
    const embed = createGeminiEmbedFn({
      models: { embedContent: async () => ({ embeddings: [{ values: [1, 2] }] }) },
    });
    await expect(embed(["a"], "query")).rejects.toThrow(/mismatch/);
    const empty = createGeminiEmbedFn({ models: { embedContent: async () => ({}) } });
    await expect(empty(["a"], "query")).rejects.toThrow(/mismatch/);
  });
});

// ── Stage 4 / AC18 — MRR@10, precomputed vectors, min score, baseline gate ──

describe("MRR@10 (AC18)", () => {
  const byId = new Map(CORPUS.map((o) => [o._id, o]));
  const expected = [{ merchant: "Ministry of Crab", bank: "commercial_bank" }];

  it("is 1/rank of the first matching offer within k, 0 on a miss, null when nothing is present", () => {
    expect(reciprocalRankAtK(["crab", "gym"], byId, expected, CORPUS)).toBe(1);
    expect(reciprocalRankAtK(["gym", "keells", "crab"], byId, expected, CORPUS)).toBeCloseTo(1 / 3);
    expect(reciprocalRankAtK(["gym", "crab"], byId, expected, CORPUS, 1)).toBe(0);
    expect(reciprocalRankAtK(["crab"], byId, [{ merchant: "Gone", bank: "hnb" }], CORPUS)).toBeNull();
  });

  it("evaluate reports mean MRR@10 per strategy and formats it", async () => {
    const report = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed });
    expect(report.mrrK).toBe(10);
    expect(report.meanMrr.vector).toBe(1);
    expect(report.meanMrr.hybrid).toBeGreaterThan(0);
    expect(report.perQuery[0].rr.vector).toBe(1);
    expect(formatReport(report)).toMatch(/vector\s+100\.0%\s+MRR@10 1\.000/);
  });

  it("reports NaN MRR for vector/hybrid when keyword-only", async () => {
    const report = await evaluate({ offers: CORPUS, queries: QUERIES });
    expect(Number.isNaN(report.meanMrr.vector)).toBe(true);
    expect(Number.isNaN(report.meanMrr.keyword)).toBe(false);
  });
});

describe("evaluate with stored vectors (--from-db)", () => {
  it("embeds only the queries when offer vectors are precomputed", async () => {
    const embed = vi.fn(fakeEmbed);
    const offerVectors = new Map(Object.entries(CONCEPT));
    const report = await evaluate({ offers: CORPUS, queries: QUERIES, embed, offerVectors });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0][1]).toBe("query");
    expect(report.meanRecall.vector).toBe(1);
  });

  it("drops vector hits below the Atlas-scale min score", async () => {
    // Atlas score 1.01 ≙ cosine > 1 → nothing survives; 0.75 ≙ cosine 0.5 keeps the concept matches.
    const offerVectors = new Map(Object.entries(CONCEPT));
    const strict = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed, offerVectors, minVectorScore: 1.01 });
    expect(strict.meanRecall.vector).toBe(0);
    const loose = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed, offerVectors, minVectorScore: 0.75 });
    expect(loose.meanRecall.vector).toBe(1);
  });

  it("vectorRank filters by a minimum cosine", () => {
    const vectors = new Map(Object.entries(CONCEPT));
    expect(vectorRank([1, 0, 0], vectors, undefined, 0.5)).toEqual(["crab", "seafood-word"]);
  });

  it("corpusFromDbRows keeps only current-profile vectors of valid offers", () => {
    const vec = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.1);
    const base = { bank: "hnb", merchant: "M", title: "T", category: "dining" };
    const { offers, vectors } = corpusFromDbRows([
      { _id: { toString: () => "a" }, ...base, embedding: vec, embeddingModel: EMBEDDING_PROFILE_ID, embeddingDims: EMBEDDING_DIMENSIONS },
      { _id: "b", ...base, embedding: vec, embeddingModel: "other/model", embeddingDims: EMBEDDING_DIMENSIONS },
      { _id: "c", ...base, embedding: [0.1], embeddingModel: EMBEDDING_PROFILE_ID, embeddingDims: EMBEDDING_DIMENSIONS },
      { _id: "d", ...base },
      { _id: "bad" },
    ]);
    expect(offers.map((o) => o._id)).toEqual(["a", "b", "c", "d"]);
    expect([...vectors.keys()]).toEqual(["a"]);
  });
});

describe("baseline gate (AC18)", () => {
  const report = (hybrid: number): EvalReport => ({
    k: 5,
    rrfK: 60,
    evaluated: 29,
    skipped: [],
    meanRecall: { keyword: 0.3, vector: 0.4, hybrid },
    mrrK: 10,
    meanMrr: { keyword: 0.2, vector: 0.3, hybrid: 0.35 },
    perQuery: [],
  });
  const baseline = (hybrid: number | null): EvalBaseline => ({
    recordedAt: "2026-12-17",
    source: "test",
    queries: 29,
    recallAt5: { keyword: 0.3, vector: 0.4, hybrid },
    mrrAt10: { keyword: null, vector: null, hybrid: null },
  });

  it("passes at or within the allowed drop", () => {
    expect(MAX_HYBRID_RECALL_DROP_POINTS).toBe(5);
    expect(checkBaseline(report(0.5), baseline(0.5)).status).toBe("pass");
    expect(checkBaseline(report(0.46), baseline(0.5)).status).toBe("pass");
    expect(checkBaseline(report(0.6), baseline(0.5)).status).toBe("pass");
  });

  it("fails when hybrid recall@5 drops more than 5 points", () => {
    const gate = checkBaseline(report(0.44), baseline(0.5));
    expect(gate.status).toBe("fail");
    expect(gate.message).toMatch(/dropped 6\.0 points/);
  });

  it("is skipped when no hybrid baseline exists or hybrid was not measured", () => {
    expect(checkBaseline(report(0.1), baseline(null)).status).toBe("skipped");
    expect(checkBaseline(report(Number.NaN), baseline(0.5)).status).toBe("skipped");
  });

  it("toBaseline rounds numbers and maps NaN to null", () => {
    const r = report(0.51234);
    r.meanRecall.vector = Number.NaN;
    const b = toBaseline(r, "src", "2026-12-17");
    expect(b.recallAt5).toEqual({ keyword: 0.3, vector: null, hybrid: 0.512 });
    expect(b.mrrAt10.hybrid).toBe(0.35);
    expect(b.queries).toBe(29);
  });

  it("the checked-in baseline.json is valid", () => {
    const b = loadBaseline(baselineFile);
    expect(b.recallAt5.keyword).toBeCloseTo(0.328);
    // The recorded hybrid baseline arms the AC18 gate and meets AC6 (hybrid ≥ keyword).
    expect(b.recallAt5.hybrid).not.toBeNull();
    expect(b.recallAt5.hybrid as number).toBeGreaterThanOrEqual(b.recallAt5.keyword as number);
    expect(() => loadBaseline({ recordedAt: "x" })).toThrow();
  });

  it("parses --from-db, --baseline and --write-baseline", () => {
    expect(parseArgs(["--from-db", "--baseline", "b.json", "--write-baseline", "o.json"])).toEqual({
      fromDb: true,
      baseline: "b.json",
      writeBaseline: "o.json",
    });
    expect(parseArgs(["--baseline", "--from-db"])).toEqual({ fromDb: true });
  });
});

describe("evaluateWithFallback", () => {
  it("returns the full report when embedding works", async () => {
    const { report, embedError } = await evaluateWithFallback({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed });
    expect(embedError).toBeUndefined();
    expect(report.meanRecall.vector).toBe(1);
  });

  it("falls back to keyword-only (gate skipped) when embedding hits the quota", async () => {
    const embed: EmbedFn = async () => {
      throw new Error("429 RESOURCE_EXHAUSTED: Embed content requests per day limit exceeded");
    };
    const { report, embedError } = await evaluateWithFallback({ offers: CORPUS, queries: QUERIES, embed });
    expect(embedError).toMatch(/RESOURCE_EXHAUSTED/);
    expect(Number.isNaN(report.meanRecall.hybrid)).toBe(true);
    expect(
      checkBaseline(report, {
        recordedAt: "x",
        source: "x",
        queries: 2,
        recallAt5: { keyword: 0, vector: 1, hybrid: 1 },
        mrrAt10: { keyword: null, vector: null, hybrid: null },
      }).status
    ).toBe("skipped");
  });

  it("runs keyword-only without an embedder", async () => {
    const { report } = await evaluateWithFallback({ offers: CORPUS, queries: QUERIES });
    expect(Number.isNaN(report.meanRecall.vector)).toBe(true);
  });
});


describe("vector score cut-off sweep", () => {
  it("embeds the queries once and reports kept / relevant hits per cut-off", async () => {
    const embed = vi.fn(fakeEmbed);
    const offerVectors = new Map(Object.entries(CONCEPT));
    const results = await sweepCutoffs({
      offers: CORPUS,
      queries: QUERIES,
      embed,
      offerVectors,
      cutoffs: [0.5, 0.75, 1.01],
    });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.minScore)).toEqual([0.5, 0.75, 1.01]);
    // 0.5 ≙ cosine 0: every offer with a non-negative cosine survives (4 per query).
    expect(results[0].meanKept).toBe(4);
    // Relevant = Ministry of Crab for "seafood", Keells for "grocery" → 2 in total.
    expect(results.every((r) => r.relevantTotal === 2)).toBe(true);
    expect(results[1].relevantKept).toBe(2);
    expect(results[1].hybridRecall).toBe(1);
    expect(results[2].meanKept).toBe(0);
    expect(results[2].relevantKept).toBe(0);
    expect(results[2].vectorRecall).toBe(0);
    // Fewer hits survive as the cut-off rises.
    expect(results[0].meanKept).toBeGreaterThan(results[1].meanKept);
  });

  it("embeds documents when no stored vectors are given, defaulting the cut-offs", async () => {
    const embed = vi.fn(fakeEmbed);
    const results = await sweepCutoffs({ offers: CORPUS, queries: QUERIES, embed });
    expect(results).toHaveLength(DEFAULT_SWEEP_CUTOFFS.length);
    expect(embed.mock.calls.map((c) => c[1])).toEqual(["document", "query"]);
  });

  it("memoizeEmbed caches by kind and texts", async () => {
    const embed = vi.fn(fakeEmbed);
    const cached = memoizeEmbed(embed);
    await cached(["seafood"], "query");
    await cached(["seafood"], "query");
    await cached(["seafood"], "document");
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it("formatSweep prints one row per cut-off with cosine and relevant counts", () => {
    const text = formatSweep([
      { minScore: 0.8, hybridRecall: 0.5, hybridMrr: 0.25, vectorRecall: Number.NaN, meanKept: 12.5, relevantTotal: 10, relevantKept: 9 },
    ]);
    expect(text).toContain("0.80");
    expect(text).toContain("0.60");
    expect(text).toContain("50.0%");
    expect(text).toContain("0.250");
    expect(text).toContain("n/a");
    expect(text).toContain("12.5");
    expect(text).toContain("9/10");
  });

  it("parseArgs reads --sweep", () => {
    expect(parseArgs(["--from-db", "--sweep"])).toEqual({ fromDb: true, sweep: true });
  });
});

describe("fusion sweep (weighted RRF)", () => {
  it("vectorWeight lets the vector list outrank keyword noise", async () => {
    // Keyword finds only the "Seafood dinner deal" decoy; vector ranks Ministry of Crab first, the decoy second.
    // k=1: plain RRF → decoy 1/2 + 1/3 beats crab 1/2; vector weight 4 → crab 4/2 beats decoy 1/2 + 4/3.
    const offerVectors = new Map(Object.entries(CONCEPT));
    const seafood = [QUERIES[0]];
    const plain = await evaluate({ offers: CORPUS, queries: seafood, embed: fakeEmbed, offerVectors, k: 1, rrfK: 1, vectorWeight: 1 });
    const weighted = await evaluate({ offers: CORPUS, queries: seafood, embed: fakeEmbed, offerVectors, k: 1, rrfK: 1, vectorWeight: 4 });
    expect(plain.meanRecall.hybrid).toBe(0);
    expect(weighted.meanRecall.hybrid).toBe(1);
  });

  it("keywordCandidates truncates only the keyword list fed into fusion", async () => {
    const offerVectors = new Map(Object.entries(CONCEPT));
    const report = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed, offerVectors, keywordCandidates: 0 });
    // With no keyword input, hybrid = vector; keyword recall itself is unchanged.
    expect(report.meanRecall.hybrid).toBe(report.meanRecall.vector);
    const full = await evaluate({ offers: CORPUS, queries: QUERIES, embed: fakeEmbed, offerVectors });
    expect(report.meanRecall.keyword).toBe(full.meanRecall.keyword);
  });

  it("scores every grid setting plus production, best first, embedding queries once", async () => {
    const embed = vi.fn(fakeEmbed);
    const offerVectors = new Map(Object.entries(CONCEPT));
    const grid = { rrfK: [10], vectorWeight: [1, 3], keywordCandidates: [5] };
    const results = await sweepFusion({ offers: CORPUS, queries: QUERIES, embed, offerVectors, grid });
    expect(embed).toHaveBeenCalledTimes(1);
    const prodIncluded = results.some(
      (r) =>
        r.rrfK === HYBRID_FUSION.rrfK &&
        r.vectorWeight === HYBRID_FUSION.vectorWeight &&
        r.keywordCandidates === HYBRID_FUSION.keywordCandidates
    );
    expect(prodIncluded).toBe(true);
    expect(results.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].hybridRecall).toBeGreaterThanOrEqual(results[i].hybridRecall);
    }
    expect(DEFAULT_FUSION_GRID.vectorWeight).toContain(1);
  });

  it("formatFusionSweep marks the production row and keeps it when outside the top rows", () => {
    const prod = { rrfK: HYBRID_FUSION.rrfK, vectorWeight: HYBRID_FUSION.vectorWeight, keywordCandidates: HYBRID_FUSION.keywordCandidates };
    const other = { rrfK: 7, vectorWeight: 9, keywordCandidates: 3 };
    const text = formatFusionSweep(
      [
        { ...other, hybridRecall: 0.9, hybridMrr: 0.8 },
        { ...prod, hybridRecall: 0.5, hybridMrr: Number.NaN },
      ],
      1
    );
    expect(text).toContain("90.0%");
    expect(text).toContain("9.0");
    expect(text).toContain("← production");
    expect(text).toContain("n/a");
  });
});
