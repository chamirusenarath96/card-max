/**
 * fetchDetailPages — unit tests
 * Spec: specs/features/101-ntb-amex-offer-detail-pages.md (AC7)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./http", () => ({ sleep: vi.fn().mockResolvedValue(undefined) }));

import { fetchDetailPages } from "./detailPages";
import { sleep } from "./http";

const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/offer-${i}`);

describe("fetchDetailPages", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns url → html for every fetched page, fetching each unique url once", async () => {
    const fetcher = vi.fn(async (url: string) => `<html>${url}</html>`);
    const list = [...urls(3), urls(1)[0]!];

    const pages = await fetchDetailPages(list, fetcher, { label: "t" });

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(pages.size).toBe(3);
    expect(pages.get("https://example.com/offer-1")).toBe("<html>https://example.com/offer-1</html>");
    expect(sleep).toHaveBeenCalled();
  });

  it("never runs more than `concurrency` requests at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetcher = vi.fn(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return "<html></html>";
    });

    const pages = await fetchDetailPages(urls(10), fetcher, { label: "t", concurrency: 3, delayMs: 0 });

    expect(pages.size).toBe(10);
    expect(peak).toBe(3);
  });

  it("leaves out pages that throw or fail isValid, without throwing", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("-0")) throw new Error("HTTP 500");
      if (url.endsWith("-1")) return "Incapsula incident ID 1";
      return "<html>ok</html>";
    });

    const pages = await fetchDetailPages(urls(3), fetcher, {
      label: "t",
      isValid: (html) => !html.includes("Incapsula"),
    });

    expect([...pages.keys()]).toEqual(["https://example.com/offer-2"]);
  });

  it("treats a page that exceeds the timeout as a failure", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((url: string) =>
      url.endsWith("-0") ? new Promise<string>(() => {}) : Promise.resolve("<html>ok</html>"),
    );

    const promise = fetchDetailPages(urls(2), fetcher, { label: "t", timeoutMs: 1000, delayMs: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    const pages = await promise;

    expect([...pages.keys()]).toEqual(["https://example.com/offer-1"]);
  });

  it("stops fetching after `maxConsecutiveFailures` failures in a row", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("HTTP 403");
    });

    const pages = await fetchDetailPages(urls(50), fetcher, {
      label: "t",
      concurrency: 1,
      delayMs: 0,
      maxConsecutiveFailures: 5,
    });

    expect(pages.size).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("a success resets the consecutive-failure count", async () => {
    let call = 0;
    const fetcher = vi.fn(async () => {
      call++;
      if (call % 3 === 0) return "<html>ok</html>";
      throw new Error("flaky");
    });

    const pages = await fetchDetailPages(urls(9), fetcher, {
      label: "t",
      concurrency: 1,
      delayMs: 0,
      maxConsecutiveFailures: 3,
    });

    expect(fetcher).toHaveBeenCalledTimes(9);
    expect(pages.size).toBe(3);
  });

  it("returns an empty map for no urls", async () => {
    const fetcher = vi.fn();
    expect((await fetchDetailPages([], fetcher, { label: "t" })).size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
