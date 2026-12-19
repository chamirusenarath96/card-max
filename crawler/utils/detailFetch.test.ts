/**
 * fetchDetailPages — unit tests
 * Spec: specs/features/083-full-offer-details.md (AC1–AC4, AC14)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./proxyProviders/registry", () => ({
  getConfiguredProviders: vi.fn(() => []),
  getBankProviderMap: vi.fn(() => ({})),
  orderedProvidersForBank: vi.fn(() => []),
}));

vi.mock("./http", async () => {
  const actual = await vi.importActual<typeof import("./http")>("./http");
  return { ...actual, sleep: vi.fn().mockResolvedValue(undefined), fetchHtml: vi.fn() };
});

import {
  fetchDetailPages,
  getDetailFetchStats,
  resetDetailFetchStats,
  resolveMaxPages,
  formatDetailFetchStats,
  SKIPPED_MAX_PAGES_ERROR,
} from "./detailFetch";
import { fetchHtml, sleep } from "./http";
import { orderedProvidersForBank } from "./proxyProviders/registry";
import type { ProxyProvider } from "./proxyProviders/types";

const BANK = "nations_trust_bank";
const parseBody = (html: string) => (html.includes("terms") ? html : null);

function provider(name: ProxyProvider["name"], impl: (url: string) => Promise<string>): ProxyProvider {
  return { name, fetchHtml: vi.fn(impl) };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("fetchDetailPages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(orderedProvidersForBank).mockReturnValue([]);
    resetDetailFetchStats();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("fetches each URL once and dedupes repeated URLs (AC1)", async () => {
    const directFetch = vi.fn(async (url: string) => `<p>terms for ${url}</p>`);

    const results = await fetchDetailPages(["https://a", "https://b", "https://a"], {
      bank: BANK,
      directFetch,
      parse: parseBody,
    });

    expect(directFetch).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.url)).toEqual(["https://a", "https://b", "https://a"]);
    expect(results[0].value).toBe("<p>terms for https://a</p>");
    expect(results[2]).toEqual(results[0]);
  });

  it("never has more than `concurrency` requests in flight (AC1)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = Array.from({ length: 7 }, () => deferred<void>());
    let call = 0;
    const directFetch = vi.fn(async () => {
      const gate = gates[call++];
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate.promise;
      inFlight--;
      return "terms";
    });

    const run = fetchDetailPages(
      Array.from({ length: 7 }, (_, i) => `https://o/${i}`),
      { bank: BANK, concurrency: 3, directFetch, parse: parseBody }
    );
    // Release requests one at a time as they start.
    for (let i = 0; i < 7; i++) {
      await vi.waitFor(() => expect(directFetch).toHaveBeenCalledTimes(Math.min(i + 3, 7)));
      gates[i].resolve();
    }
    const results = await run;

    expect(maxInFlight).toBe(3);
    expect(results.every((r) => r.value === "terms")).toBe(true);
  });

  it("returns results in input order when fetches resolve out of order (AC1)", async () => {
    const gates: Record<string, ReturnType<typeof deferred<string>>> = {
      "https://1": deferred(),
      "https://2": deferred(),
      "https://3": deferred(),
    };
    const directFetch = vi.fn((url: string) => gates[url].promise);

    const run = fetchDetailPages(Object.keys(gates), {
      bank: BANK,
      concurrency: 3,
      directFetch,
      parse: parseBody,
    });
    await vi.waitFor(() => expect(directFetch).toHaveBeenCalledTimes(3));
    gates["https://3"].resolve("terms 3");
    gates["https://1"].resolve("terms 1");
    gates["https://2"].resolve("terms 2");
    const results = await run;

    expect(results.map((r) => r.value)).toEqual(["terms 1", "terms 2", "terms 3"]);
  });

  it("awaits the `delayMs` sleep before each request (AC1)", async () => {
    const order: string[] = [];
    vi.mocked(sleep).mockImplementation(async (ms: number) => {
      order.push(`sleep:${ms}`);
    });
    const directFetch = vi.fn(async (url: string) => {
      order.push(`fetch:${url}`);
      return "terms";
    });

    await fetchDetailPages(["https://a", "https://b"], {
      bank: BANK,
      concurrency: 1,
      delayMs: 250,
      directFetch,
      parse: parseBody,
    });

    expect(order).toEqual(["sleep:250", "fetch:https://a", "sleep:250", "fetch:https://b"]);
  });

  it("uses the default 800 ms delay and the plain fetchHtml direct fetch with no extra delay", async () => {
    vi.mocked(fetchHtml).mockResolvedValue("terms");

    const [result] = await fetchDetailPages(["https://a"], { bank: BANK, parse: parseBody });

    expect(sleep).toHaveBeenCalledWith(800);
    expect(fetchHtml).toHaveBeenCalledWith("https://a", 0);
    expect(result).toEqual({ url: "https://a", value: "terms", viaProxy: false });
  });

  it("falls back to the first provider when the direct fetch throws, with viaProxy: true (AC2)", async () => {
    const first = provider("brightdata-unlocker", async () => "proxied terms");
    const second = provider("webscrapingapi", async () => "second terms");
    vi.mocked(orderedProvidersForBank).mockReturnValue([first, second]);
    const directFetch = vi.fn().mockRejectedValue(new Error("HTTP 403"));

    const [result] = await fetchDetailPages(["https://a"], { bank: BANK, directFetch, parse: parseBody });

    expect(orderedProvidersForBank).toHaveBeenCalledWith(BANK, expect.any(Array), expect.any(Object));
    expect(first.fetchHtml).toHaveBeenCalledWith("https://a", BANK);
    expect(second.fetchHtml).not.toHaveBeenCalled();
    expect(result).toEqual({ url: "https://a", value: "proxied terms", viaProxy: true });
  });

  it("falls back to a provider when the direct fetch returns a block page (AC2)", async () => {
    const isBlocked = (html: string) => html.includes("Incapsula");
    const first = provider("brightdata-unlocker", async () => "<html>Incapsula incident</html>");
    const second = provider("brightdata-residential", async () => "real terms");
    vi.mocked(orderedProvidersForBank).mockReturnValue([first, second]);
    const directFetch = vi.fn().mockResolvedValue("<html>Incapsula incident</html>");

    const [result] = await fetchDetailPages(["https://a"], {
      bank: BANK,
      directFetch,
      isBlocked,
      parse: parseBody,
    });

    expect(first.fetchHtml).toHaveBeenCalled();
    expect(second.fetchHtml).toHaveBeenCalled();
    expect(result).toEqual({ url: "https://a", value: "real terms", viaProxy: true });
  });

  it("never calls the direct fetch with skipDirect: true (AC2)", async () => {
    const first = provider("brightdata-unlocker", async () => "proxied terms");
    vi.mocked(orderedProvidersForBank).mockReturnValue([first]);
    const directFetch = vi.fn().mockResolvedValue("direct terms");

    const [result] = await fetchDetailPages(["https://a"], {
      bank: BANK,
      directFetch,
      skipDirect: true,
      parse: parseBody,
    });

    expect(directFetch).not.toHaveBeenCalled();
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(result.viaProxy).toBe(true);
    expect(result.value).toBe("proxied terms");
  });

  it("resolves with value: null and an error when direct and every provider fail (AC3)", async () => {
    vi.mocked(orderedProvidersForBank).mockReturnValue([
      provider("brightdata-unlocker", async () => {
        throw new Error("unlocker 502");
      }),
      provider("webscrapingapi", async () => {
        throw new Error("wsa timeout");
      }),
    ]);
    const directFetch = vi.fn().mockRejectedValue(new Error("HTTP 403"));

    const results = await fetchDetailPages(["https://a"], { bank: BANK, directFetch, parse: parseBody });

    expect(results).toEqual([
      { url: "https://a", value: null, error: "webscrapingapi failed: wsa timeout", viaProxy: false },
    ]);
  });

  it("resolves with value: null when the direct fetch fails and no provider is configured (AC3)", async () => {
    const directFetch = vi.fn().mockRejectedValue(new Error("HTTP 403"));

    const [result] = await fetchDetailPages(["https://a"], { bank: BANK, directFetch, parse: parseBody });

    expect(result.value).toBeNull();
    expect(result.error).toMatch(/direct fetch failed: HTTP 403; no proxy provider is configured/);
  });

  it("resolves with value: null when parse returns null or throws (AC3)", async () => {
    const directFetch = vi.fn(async (url: string) => url);
    const parse = (html: string) => {
      if (html.endsWith("throw")) throw new Error("bad markup");
      return null;
    };

    const results = await fetchDetailPages(["https://null", "https://throw"], {
      bank: BANK,
      directFetch,
      parse,
    });

    expect(results).toEqual([
      { url: "https://null", value: null, error: "parse returned nothing", viaProxy: false },
      { url: "https://throw", value: null, error: "parse failed: bad markup", viaProxy: false },
    ]);
  });

  it("does not fetch URLs beyond maxPages and marks them skipped (AC3)", async () => {
    const directFetch = vi.fn(async () => "terms");

    const results = await fetchDetailPages(["https://1", "https://2", "https://1", "https://3"], {
      bank: BANK,
      maxPages: 2,
      directFetch,
      parse: parseBody,
    });

    expect(directFetch).toHaveBeenCalledTimes(2);
    expect(directFetch).not.toHaveBeenCalledWith("https://3");
    expect(results[3]).toEqual({ url: "https://3", value: null, error: SKIPPED_MAX_PAGES_ERROR, viaProxy: false });
    expect(results.slice(0, 3).every((r) => r.value === "terms")).toBe(true);
  });

  it("reads the page cap from DETAIL_FETCH_MAX_PAGES, defaulting to 200 (AC3)", () => {
    expect(resolveMaxPages({})).toBe(200);
    expect(resolveMaxPages({ DETAIL_FETCH_MAX_PAGES: "25" })).toBe(25);
    expect(resolveMaxPages({ DETAIL_FETCH_MAX_PAGES: "0" })).toBe(0);
    expect(resolveMaxPages({ DETAIL_FETCH_MAX_PAGES: "abc" })).toBe(200);
    expect(resolveMaxPages({ DETAIL_FETCH_MAX_PAGES: "-3" })).toBe(200);
  });

  it("getDetailFetchStats counts match the results and resetDetailFetchStats clears them (AC4)", async () => {
    vi.mocked(orderedProvidersForBank).mockReturnValue([
      provider("brightdata-unlocker", async () => "proxied terms"),
    ]);
    const directFetch = vi.fn(async (url: string) => {
      if (url === "https://blocked") throw new Error("HTTP 403");
      if (url === "https://empty") return "<html>nothing</html>";
      return "terms";
    });

    expect(getDetailFetchStats(BANK)).toBeUndefined();
    await fetchDetailPages(["https://ok", "https://blocked", "https://empty", "https://skip"], {
      bank: BANK,
      maxPages: 3,
      directFetch,
      parse: parseBody,
    });
    expect(getDetailFetchStats(BANK)).toEqual({ attempted: 3, succeeded: 2, failed: 1, viaProxy: 1 });

    // A second call for the same bank accumulates; other banks stay separate.
    await fetchDetailPages(["https://ok2"], { bank: BANK, directFetch, parse: parseBody });
    expect(getDetailFetchStats(BANK)).toEqual({ attempted: 4, succeeded: 3, failed: 1, viaProxy: 1 });
    expect(getDetailFetchStats("peoples_bank")).toBeUndefined();

    resetDetailFetchStats();
    expect(getDetailFetchStats(BANK)).toBeUndefined();
  });

  it("formats the one-line per-bank log (AC4)", () => {
    expect(formatDetailFetchStats(BANK, { attempted: 5, succeeded: 4, failed: 1, viaProxy: 2 })).toBe(
      "[nations_trust_bank] detail pages: attempted=5 succeeded=4 failed=1 viaProxy=2"
    );
  });
});
