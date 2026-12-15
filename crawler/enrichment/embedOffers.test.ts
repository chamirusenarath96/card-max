/**
 * Stage 1 embedding population — unit tests (mocked provider + model)
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (AC3, AC4, AC13, AC17)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { findMock, bulkWriteMock } = vi.hoisted(() => ({
  findMock: vi.fn(),
  bulkWriteMock: vi.fn(),
}));
vi.mock("../../src/lib/models/offer.model", () => ({
  OfferModel: { find: findMock, bulkWrite: bulkWriteMock },
}));

import { runEmbedding, selectStaleOffers, EMBEDDING_CANDIDATE_FIELDS } from "./embedOffers";
import {
  EMBEDDING_DIMS,
  EMBEDDING_PROFILE_ID,
  EmbeddingError,
} from "../../src/lib/ai/embeddingProfile";
import {
  EMBEDDING_INPUT_VERSION,
  buildEmbeddingInput,
  hashEmbeddingInput,
} from "../../src/lib/ai/embeddingInput";

const vec = () => new Array<number>(EMBEDDING_DIMS).fill(0.5);
const NOW = new Date("2026-12-15T00:00:00Z");

function offer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: id,
    bank: "hnb",
    bankDisplayName: "HNB",
    merchant: `Merchant ${id}`,
    title: `Offer ${id}`,
    description: "Weekends only.",
    discountLabel: "10% off",
    category: "dining",
    ...overrides,
  };
}

/** An offer whose stored metadata matches its current text — must be skipped. */
function embeddedOffer(id: string) {
  const o = offer(id);
  return {
    ...o,
    embeddingModel: EMBEDDING_PROFILE_ID,
    embeddingDims: EMBEDDING_DIMS,
    embeddingInputVersion: EMBEDDING_INPUT_VERSION,
    embeddingInputHash: hashEmbeddingInput(buildEmbeddingInput(o)),
  };
}

function mockOffers(docs: unknown[]) {
  const lean = vi.fn().mockResolvedValue(docs);
  const select = vi.fn().mockReturnValue({ lean });
  findMock.mockReturnValue({ select });
  return { select };
}

type BulkOp = { updateOne: { filter: { _id: string }; update: { $set: Record<string, unknown> }; timestamps: boolean } };
const writtenIds = () =>
  bulkWriteMock.mock.calls.flatMap(([ops]) => (ops as BulkOp[]).map((op) => op.updateOne.filter._id));

beforeEach(() => {
  findMock.mockReset();
  bulkWriteMock.mockReset().mockResolvedValue({});
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("runEmbedding (AC3)", () => {
  it("reads only non-expired offers, without the vector field", async () => {
    const { select } = mockOffers([]);
    await runEmbedding({ transport: vi.fn(), now: () => NOW });

    expect(findMock).toHaveBeenCalledWith({ isExpired: { $ne: true } });
    expect(select).toHaveBeenCalledWith(EMBEDDING_CANDIDATE_FIELDS);
    expect(EMBEDDING_CANDIDATE_FIELDS.split(" ")).not.toContain("embedding");
  });

  it("embeds new offers, skips unchanged ones, re-embeds changed ones", async () => {
    const unchanged = embeddedOffer("same");
    const changed = { ...embeddedOffer("changed"), title: "New title" };
    mockOffers([offer("new"), unchanged, changed]);
    const transport = vi.fn(async (texts: string[]) => texts.map(vec));

    const summary = await runEmbedding({ transport, now: () => NOW });

    expect(summary).toEqual({ candidates: 3, stale: 2, embedded: 2, failed: 0, halted: false });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toEqual([
      buildEmbeddingInput(offer("new")),
      buildEmbeddingInput(changed),
    ]);
    expect(writtenIds()).toEqual(["new", "changed"]);
  });

  it("writes the vector with full version metadata (AC17) and leaves updatedAt alone", async () => {
    mockOffers([offer("a")]);
    await runEmbedding({ transport: async (t) => t.map(vec), now: () => NOW });

    const [ops] = bulkWriteMock.mock.calls[0] as [BulkOp[]];
    expect(ops[0].updateOne.timestamps).toBe(false);
    expect(ops[0].updateOne.update.$set).toEqual({
      embedding: vec(),
      embeddingModel: "google/gemini-embedding-001",
      embeddingDims: 768,
      embeddingInputVersion: EMBEDDING_INPUT_VERSION,
      embeddingInputHash: hashEmbeddingInput(buildEmbeddingInput(offer("a"))),
      embeddedAt: NOW,
    });
  });

  it("does nothing when every vector is current", async () => {
    mockOffers([embeddedOffer("a"), embeddedOffer("b")]);
    const transport = vi.fn();

    const summary = await runEmbedding({ transport });

    expect(summary.stale).toBe(0);
    expect(transport).not.toHaveBeenCalled();
    expect(bulkWriteMock).not.toHaveBeenCalled();
  });

  it("embeds in batches of 100", async () => {
    mockOffers(Array.from({ length: 250 }, (_, i) => offer(`o${i}`)));
    const transport = vi.fn(async (texts: string[]) => texts.map(vec));

    const summary = await runEmbedding({ transport });

    expect(transport.mock.calls.map(([t]) => t.length)).toEqual([100, 100, 50]);
    expect(bulkWriteMock).toHaveBeenCalledTimes(3);
    expect(summary.embedded).toBe(250);
  });
});

describe("runEmbedding — provider failures (AC4, AC13)", () => {
  const offers = Array.from({ length: 250 }, (_, i) => offer(`o${i}`));

  it("skips a batch that hits a provider error, logs it and processes the remaining batches", async () => {
    mockOffers(offers);
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValueOnce(new Error("503 unavailable"))
      .mockImplementationOnce(async (t: string[]) => t.map(vec));

    const summary = await runEmbedding({ transport });

    expect(summary).toMatchObject({ embedded: 150, failed: 100, halted: false });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(writtenIds()).not.toContain("o150");
    expect(writtenIds()).toContain("o249");
    expect(console.warn).toHaveBeenCalled();
  });

  it("stops embedding on quota exhaustion (429) mid-run and resolves instead of throwing", async () => {
    mockOffers(offers);
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValueOnce(Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 }));

    const summary = await runEmbedding({ transport });

    expect(summary).toMatchObject({ embedded: 100, failed: 150, halted: true });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(bulkWriteMock).toHaveBeenCalledTimes(1);
  });

  it("never falls back to a different model or dimension — a bad response skips the batch", async () => {
    mockOffers([offer("a")]);
    const transport = vi.fn(async (t: string[]) => t.map(() => new Array<number>(3072).fill(0)));

    const summary = await runEmbedding({ transport });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ embedded: 0, failed: 1 });
    expect(bulkWriteMock).not.toHaveBeenCalled();
  });

  it("halts on a config error (missing key)", async () => {
    mockOffers(offers);
    const transport = vi.fn().mockRejectedValue(new EmbeddingError("config", "no key"));

    const summary = await runEmbedding({ transport });

    expect(summary).toMatchObject({ embedded: 0, failed: 250, halted: true });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("counts a failed DB write as failed and keeps going", async () => {
    mockOffers(offers);
    bulkWriteMock.mockRejectedValueOnce(new Error("write conflict"));

    const summary = await runEmbedding({ transport: async (t) => t.map(vec) });

    expect(summary).toMatchObject({ embedded: 150, failed: 100, halted: false });
  });
});

describe("selectStaleOffers", () => {
  it("returns the composed text and its hash for each stale offer", () => {
    const [p] = selectStaleOffers([offer("x")]);
    const text = buildEmbeddingInput(offer("x"));
    expect(p).toMatchObject({ id: "x", text, hash: hashEmbeddingInput(text) });
  });
});
