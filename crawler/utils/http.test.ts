/**
 * fetchHtml timeout — spec 096 / issue #225 (AC1)
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchHtml, FetchTimeoutError } from "./http";

/** fetch stub that never resolves until its AbortSignal fires. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    }),
  );
}

describe("fetchHtml (spec 096)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("throws FetchTimeoutError naming the URL when timeoutMs elapses (AC1)", async () => {
    vi.stubGlobal("fetch", hangingFetch());

    const p = fetchHtml("https://example.test/slow", 0, { timeoutMs: 20 });

    await expect(p).rejects.toBeInstanceOf(FetchTimeoutError);
    await expect(p).rejects.toThrow("Timed out after 20ms fetching https://example.test/slow");
  });

  it("passes an AbortSignal only when timeoutMs is set (AC1)", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>ok</html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchHtml("https://example.test/a", 0)).resolves.toBe("<html>ok</html>");
    await expect(fetchHtml("https://example.test/b", 0, { timeoutMs: 5000 })).resolves.toBe("<html>ok</html>");

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0]![1].signal).toBeUndefined();
    expect(calls[1]![1].signal).toBeInstanceOf(AbortSignal);
  });

  it("still throws 'HTTP <status>' for non-OK responses, not a timeout (AC1)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));

    await expect(fetchHtml("https://example.test/x", 0, { timeoutMs: 5000 })).rejects.toThrow(
      "HTTP 503 fetching https://example.test/x",
    );
  });

  it("rethrows network errors unchanged (AC1)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));

    await expect(fetchHtml("https://example.test/x", 0, { timeoutMs: 5000 })).rejects.toThrow("fetch failed");
  });
});
