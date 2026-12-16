/**
 * Offer embedding job entrypoint — unit tests
 * Spec: specs/features/101-offer-embedding-job.md (AC7)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { connectDb, disconnectDb, runEmbedding } = vi.hoisted(() => ({
  connectDb: vi.fn(),
  disconnectDb: vi.fn(),
  runEmbedding: vi.fn(),
}));
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));
vi.mock("../utils/db", () => ({ connectDb, disconnectDb }));
vi.mock("./embedOffers", () => ({ runEmbedding }));

import { main } from "./embedRun";

const SUMMARY = { candidates: 2, stale: 2, embedded: 2, failed: 0, deferred: 0, halted: false, quotaRetries: 0 };

describe("embedRun main()", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    connectDb.mockReset().mockResolvedValue(undefined);
    disconnectDb.mockReset().mockResolvedValue(undefined);
    runEmbedding.mockReset().mockResolvedValue(SUMMARY);
    process.env.MONGODB_URI = "mongodb://localhost/test";
    process.env.GEMINI_API_KEY = "test-key";
  });
  afterEach(() => {
    delete process.env.MONGODB_URI;
    delete process.env.GEMINI_API_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
    vi.restoreAllMocks();
  });

  it("returns 1 without connecting when MONGODB_URI is missing", async () => {
    delete process.env.MONGODB_URI;
    expect(await main()).toBe(1);
    expect(connectDb).not.toHaveBeenCalled();
  });

  it("returns 1 without connecting when no embedding credentials are set", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
    delete process.env.VERCEL_OIDC_TOKEN;
    expect(await main()).toBe(1);
    expect(connectDb).not.toHaveBeenCalled();
  });

  it("runs with only AI_GATEWAY_API_KEY set (no Gemini key)", async () => {
    delete process.env.GEMINI_API_KEY;
    process.env.AI_GATEWAY_API_KEY = "vck_test";
    expect(await main()).toBe(0);
    expect(runEmbedding).toHaveBeenCalledTimes(1);
  });

  it("runs the embedding job, logs the summary and disconnects", async () => {
    expect(await main()).toBe(0);
    expect(runEmbedding).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"embedded": 2'));
    expect(disconnectDb).toHaveBeenCalled();
  });

  it("still returns 0 when embedding halted on quota or deferred offers", async () => {
    runEmbedding.mockResolvedValue({ ...SUMMARY, halted: true, deferred: 100 });
    expect(await main()).toBe(0);
    expect(console.warn).toHaveBeenCalled();
  });

  it("propagates a DB connection failure (→ exit 1 in the CLI wrapper)", async () => {
    connectDb.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(main()).rejects.toThrow("ECONNREFUSED");
    expect(runEmbedding).not.toHaveBeenCalled();
  });

  it("disconnects even when the embedding step throws", async () => {
    runEmbedding.mockRejectedValue(new Error("boom"));
    await expect(main()).rejects.toThrow("boom");
    expect(disconnectDb).toHaveBeenCalled();
  });
});
