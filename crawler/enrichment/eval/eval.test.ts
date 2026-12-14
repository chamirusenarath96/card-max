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
  evaluate,
  formatReport,
  EMBEDDING_DESCRIPTION_CHARS,
  type EvalOffer,
  type EvalQuery,
  type EmbedFn,
} from "./eval";
import {
  parseArgs,
  loadQueries,
  loadCorpus,
  createGeminiEmbedFn,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
} from "./runEval";
import queryFile from "./semanticQueries.json";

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
    expect(report.rrfK).toBe(60);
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
