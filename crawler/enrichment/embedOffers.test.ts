/**
 * Offer embedding job — unit tests (mocked provider + model, fake clock)
 * Specs: specs/features/101-offer-embedding-job.md (AC2–AC6)
 *        specs/features/087-offer-embeddings-semantic-search-rag.md (AC3, AC13, AC17)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { findMock, bulkWriteMock } = vi.hoisted(() => ({
  findMock: vi.fn(),
  bulkWriteMock: vi.fn(),
}));
vi.mock("../../src/lib/models/offer.model", () => ({
  OfferModel: { find: findMock, bulkWrite: bulkWriteMock },
}));

import {
  runEmbedding,
  selectStaleOffers,
  EMBEDDING_CANDIDATE_FIELDS,
  type RunEmbeddingOptions,
} from "./embedOffers";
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

/** Fake clock + sleep: sleeping advances the clock, so pacing is observable without real time. */
function fakeTime() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    clock: () => t,
    sleep: vi.fn(async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    }),
    sleeps,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** Defaults for tests: no real waits, generous limits unless a test sets them. */
function run(opts: RunEmbeddingOptions = {}) {
  const time = fakeTime();
  return runEmbedding({
    clock: time.clock,
    sleep: time.sleep,
    requestsPerMinute: 100,
    maxPerRun: 10_000,
    now: () => NOW,
    ...opts,
  });
}

const okTransport = () => vi.fn(async (texts: string[]) => texts.map(vec));

/** A Gemini-style 429 as the SDK throws it. */
function rateLimit(scope: "PerMinute" | "PerDay", retry = "12s") {
  return Object.assign(
    new Error(
      `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"EmbedContentRequests${scope}PerUserPerProjectPerModel-FreeTier"},{"retryDelay":"${retry}"}]}}`
    ),
    { status: 429 }
  );
}

beforeEach(() => {
  findMock.mockReset();
  bulkWriteMock.mockReset().mockResolvedValue({});
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  delete process.env.EMBED_REQUESTS_PER_MINUTE;
  delete process.env.EMBED_MAX_PER_RUN;
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.VERCEL_OIDC_TOKEN;
});

describe("runEmbedding — what gets embedded (087 AC3, AC17)", () => {
  it("reads only non-expired offers, without the vector field", async () => {
    const { select } = mockOffers([]);
    await run({ transport: vi.fn() });

    expect(findMock).toHaveBeenCalledWith({ isExpired: { $ne: true } });
    expect(select).toHaveBeenCalledWith(EMBEDDING_CANDIDATE_FIELDS);
    expect(EMBEDDING_CANDIDATE_FIELDS.split(" ")).not.toContain("embedding");
  });

  it("embeds new offers, skips unchanged ones, re-embeds changed ones", async () => {
    const unchanged = embeddedOffer("same");
    const changed = { ...embeddedOffer("changed"), title: "New title" };
    mockOffers([offer("new"), unchanged, changed]);
    const transport = okTransport();

    const summary = await run({ transport });

    expect(summary).toEqual({
      candidates: 3,
      stale: 2,
      embedded: 2,
      failed: 0,
      deferred: 0,
      halted: false,
      quotaRetries: 0,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    // Changed offers go first (spec 101 AC9).
    expect(transport.mock.calls[0][0]).toEqual([buildEmbeddingInput(changed), buildEmbeddingInput(offer("new"))]);
    expect(writtenIds()).toEqual(["changed", "new"]);
  });

  it("does nothing when every vector is current", async () => {
    mockOffers([embeddedOffer("a"), embeddedOffer("b")]);
    const transport = vi.fn();

    const summary = await run({ transport });

    expect(summary.stale).toBe(0);
    expect(transport).not.toHaveBeenCalled();
    expect(bulkWriteMock).not.toHaveBeenCalled();
  });
});

describe("runEmbedding — free-tier pacing (101 AC2, AC3)", () => {
  it("uses batches of min(100, rpm) and keeps every rolling minute within rpm", async () => {
    mockOffers(Array.from({ length: 200 }, (_, i) => offer(`o${i}`)));
    const time = fakeTime();
    const sentAt: { at: number; n: number }[] = [];
    const transport = vi.fn(async (texts: string[]) => {
      sentAt.push({ at: time.clock(), n: texts.length });
      return texts.map(vec);
    });

    const summary = await runEmbedding({ transport, clock: time.clock, sleep: time.sleep, requestsPerMinute: 80 });

    expect(transport.mock.calls.map(([t]) => t.length)).toEqual([80, 80, 40]);
    for (const s of sentAt) {
      const inWindow = sentAt.filter((o) => o.at > s.at - 60_000 && o.at <= s.at).reduce((n, o) => n + o.n, 0);
      expect(inWindow).toBeLessThanOrEqual(80);
    }
    expect(time.sleeps).toEqual([60_000, 60_000]);
    expect(summary.embedded).toBe(200);
  });

  it("caps batches at 100 even when the rpm is higher", async () => {
    mockOffers(Array.from({ length: 250 }, (_, i) => offer(`o${i}`)));
    const transport = okTransport();

    await run({ transport, requestsPerMinute: 500 });

    expect(transport.mock.calls.map(([t]) => t.length)).toEqual([100, 100, 50]);
  });

  it("does not wait when the previous batches already left the window", async () => {
    mockOffers(Array.from({ length: 160 }, (_, i) => offer(`o${i}`)));
    const time = fakeTime();
    const transport = vi.fn(async (texts: string[]) => {
      time.advance(61_000); // a slow call
      return texts.map(vec);
    });

    await runEmbedding({ transport, clock: time.clock, sleep: time.sleep, requestsPerMinute: 80 });

    expect(time.sleeps).toEqual([]);
  });

  it("sends at most maxPerRun texts and reports the rest as deferred, not failed", async () => {
    mockOffers(Array.from({ length: 30 }, (_, i) => offer(`o${i}`)));
    const transport = okTransport();

    const summary = await run({ transport, maxPerRun: 25 });

    expect(transport.mock.calls.flatMap(([t]) => t)).toHaveLength(25);
    expect(summary).toMatchObject({ stale: 30, embedded: 25, failed: 0, deferred: 5 });
  });

  it("reads the limits from EMBED_REQUESTS_PER_MINUTE / EMBED_MAX_PER_RUN", async () => {
    process.env.EMBED_REQUESTS_PER_MINUTE = "10";
    process.env.EMBED_MAX_PER_RUN = "15";
    mockOffers(Array.from({ length: 30 }, (_, i) => offer(`o${i}`)));
    const transport = okTransport();
    const time = fakeTime();

    const summary = await runEmbedding({ transport, clock: time.clock, sleep: time.sleep });

    expect(transport.mock.calls.map(([t]) => t.length)).toEqual([10, 5]);
    expect(summary.deferred).toBe(15);
  });

  it("uses the gateway defaults (1000/min → batches of 100, 5000/run) when AI_GATEWAY_API_KEY is set", async () => {
    process.env.AI_GATEWAY_API_KEY = "vck_test";
    mockOffers(Array.from({ length: 5100 }, (_, i) => offer(`o${i}`)));
    const transport = okTransport();
    const time = fakeTime();

    const summary = await runEmbedding({ transport, clock: time.clock, sleep: time.sleep });

    expect(transport.mock.calls[0][0]).toHaveLength(100);
    expect(summary).toMatchObject({ embedded: 5000, deferred: 100 });
    // 50 batches at 1000/min → 5 windows → 4 waits.
    expect(time.sleeps).toHaveLength(4);
  });

  it("falls back to the direct free-tier defaults (80/min, 900/run) for invalid env values", async () => {
    process.env.EMBED_REQUESTS_PER_MINUTE = "abc";
    process.env.EMBED_MAX_PER_RUN = "-3";
    mockOffers(Array.from({ length: 950 }, (_, i) => offer(`o${i}`)));
    const transport = okTransport();
    const time = fakeTime();

    const summary = await runEmbedding({ transport, clock: time.clock, sleep: time.sleep });

    expect(transport.mock.calls[0][0]).toHaveLength(80);
    expect(summary).toMatchObject({ embedded: 900, deferred: 50 });
  });
});

describe("runEmbedding — rate limits and failures (101 AC4, AC6)", () => {
  const offers = Array.from({ length: 250 }, (_, i) => offer(`o${i}`));

  it("waits out a per-minute 429 (retry delay + 1s) and retries the same batch", async () => {
    mockOffers(offers);
    const time = fakeTime();
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValueOnce(rateLimit("PerMinute", "12s"))
      .mockImplementation(async (t: string[]) => t.map(vec));

    const summary = await runEmbedding({
      transport,
      clock: time.clock,
      sleep: time.sleep,
      requestsPerMinute: 100,
      maxPerRun: 10_000,
    });

    expect(time.sleeps).toContain(13_000);
    expect(transport.mock.calls[1][0]).toEqual(transport.mock.calls[2][0]);
    expect(summary).toMatchObject({ embedded: 250, failed: 0, halted: false, quotaRetries: 1 });
  });

  it("waits 60s when a 429 gives no retry delay", async () => {
    mockOffers([offer("a")]);
    const time = fakeTime();
    const transport = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 }))
      .mockImplementation(async (t: string[]) => t.map(vec));

    const summary = await runEmbedding({ transport, clock: time.clock, sleep: time.sleep });

    expect(time.sleeps).toContain(60_000);
    expect(summary.embedded).toBe(1);
  });

  it("halts on a per-day 429 without retrying, and still upserts what it embedded", async () => {
    mockOffers(offers);
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValueOnce(rateLimit("PerDay"));

    const summary = await run({ transport });

    expect(transport).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ embedded: 100, failed: 150, halted: true, quotaRetries: 0 });
    expect(writtenIds()).toHaveLength(100);
  });

  it("halts after 3 retries when the per-minute 429 keeps coming back", async () => {
    mockOffers(offers);
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValue(rateLimit("PerMinute"));

    const summary = await run({ transport });

    expect(transport).toHaveBeenCalledTimes(5); // 1 ok + 1 first try + 3 retries
    expect(summary).toMatchObject({ embedded: 100, failed: 150, halted: true, quotaRetries: 3 });
  });

  it("halts on a config error (missing key) with no retry", async () => {
    mockOffers(offers);
    const transport = vi.fn().mockRejectedValue(new EmbeddingError("config", "no key"));

    const summary = await run({ transport });

    expect(summary).toMatchObject({ embedded: 0, failed: 250, halted: true });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(bulkWriteMock).not.toHaveBeenCalled();
  });

  it("skips a batch that hits a provider error and processes the remaining batches", async () => {
    mockOffers(offers);
    const transport = vi
      .fn()
      .mockImplementationOnce(async (t: string[]) => t.map(vec))
      .mockRejectedValueOnce(new Error("503 unavailable"))
      .mockImplementationOnce(async (t: string[]) => t.map(vec));

    const summary = await run({ transport });

    expect(summary).toMatchObject({ embedded: 150, failed: 100, halted: false });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(writtenIds()).not.toContain("o150");
    expect(writtenIds()).toContain("o249");
  });

  it("never falls back to a different model or dimension — a bad response skips the batch", async () => {
    mockOffers([offer("a")]);
    const transport = vi.fn(async (t: string[]) => t.map(() => new Array<number>(3072).fill(0)));

    const summary = await run({ transport });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ embedded: 0, failed: 1 });
    expect(bulkWriteMock).not.toHaveBeenCalled();
  });
});

describe("runEmbedding — upsert phase (101 AC5)", () => {
  it("writes nothing until every embed call is done", async () => {
    mockOffers(Array.from({ length: 250 }, (_, i) => offer(`o${i}`)));
    const writesSeenDuringEmbed: number[] = [];
    const transport = vi.fn(async (texts: string[]) => {
      writesSeenDuringEmbed.push(bulkWriteMock.mock.calls.length);
      return texts.map(vec);
    });

    await run({ transport });

    expect(writesSeenDuringEmbed).toEqual([0, 0, 0]);
    expect(bulkWriteMock).toHaveBeenCalledTimes(3);
  });

  it("writes in chunks of ≤ 100 with full version metadata and leaves updatedAt alone", async () => {
    mockOffers([offer("a"), ...Array.from({ length: 149 }, (_, i) => offer(`o${i}`))]);

    await run({ transport: okTransport() });

    const sizes = bulkWriteMock.mock.calls.map(([ops]) => (ops as BulkOp[]).length);
    expect(sizes).toEqual([100, 50]);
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

  it("counts a failed chunk write as failed and still writes the other chunks", async () => {
    mockOffers(Array.from({ length: 250 }, (_, i) => offer(`o${i}`)));
    bulkWriteMock.mockRejectedValueOnce(new Error("write conflict"));

    const summary = await run({ transport: okTransport() });

    expect(bulkWriteMock).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({ embedded: 150, failed: 100, halted: false });
  });

  it("still upserts the vectors it has when the embed phase throws unexpectedly", async () => {
    mockOffers(Array.from({ length: 150 }, (_, i) => offer(`o${i}`)));
    const time = fakeTime();
    let calls = 0;
    const sleep = vi.fn(async (ms: number) => {
      calls++;
      if (calls === 1) throw new Error("timer exploded");
      await time.sleep(ms);
    });

    await expect(
      runEmbedding({ transport: okTransport(), clock: time.clock, sleep, requestsPerMinute: 100, now: () => NOW })
    ).rejects.toThrow("timer exploded");

    expect(writtenIds()).toHaveLength(100);
  });
});

describe("selectStaleOffers — changed offers first (101 AC9)", () => {
  it("puts offers whose stored vector is outdated ahead of never-embedded ones, keeping order within each group", () => {
    const changedA = { ...embeddedOffer("cA"), description: "Now weekdays too." };
    const changedB = { ...embeddedOffer("cB"), discountLabel: "20% off" };
    const pending = selectStaleOffers([offer("n1"), changedA, embeddedOffer("same"), offer("n2"), changedB]);

    expect(pending.map((p) => [p.id, p.kind])).toEqual([
      ["cA", "changed"],
      ["cB", "changed"],
      ["n1", "new"],
      ["n2", "new"],
    ]);
  });

  it("treats a vector from an older model/input version as changed", () => {
    const [p] = selectStaleOffers([{ ...embeddedOffer("old"), embeddingInputVersion: 0 }]);
    expect(p.kind).toBe("changed");
  });

  it("spends a capped run on changed offers before the backlog", async () => {
    const backlog = Array.from({ length: 5 }, (_, i) => offer(`n${i}`));
    const changed = Array.from({ length: 3 }, (_, i) => ({ ...embeddedOffer(`c${i}`), title: `Edited ${i}` }));
    mockOffers([...backlog, ...changed]);

    const summary = await run({ transport: okTransport(), maxPerRun: 4 });

    expect(writtenIds()).toEqual(["c0", "c1", "c2", "n0"]);
    expect(summary).toMatchObject({ embedded: 4, deferred: 4 });
  });
});

describe("selectStaleOffers", () => {
  it("returns the composed text and its hash for each stale offer", () => {
    const [p] = selectStaleOffers([offer("x")]);
    const text = buildEmbeddingInput(offer("x"));
    expect(p).toMatchObject({ id: "x", text, hash: hashEmbeddingInput(text) });
  });
});
