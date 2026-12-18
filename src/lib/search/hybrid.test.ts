import { describe, it, expect } from "vitest";
import { reciprocalRankFusion, fuseRankedIds, DEFAULT_RRF_K, HYBRID_FUSION } from "./hybrid";

describe("reciprocalRankFusion (spec 087)", () => {
  it("defaults k to 60", () => {
    expect(DEFAULT_RRF_K).toBe(60);
  });

  it("sums 1/(k+rank) across lists", () => {
    const [top] = reciprocalRankFusion([["a", "b"], ["a"]], 60);
    expect(top.id).toBe("a");
    expect(top.score).toBeCloseTo(1 / 61 + 1 / 61, 10);
  });

  it("ranks an id present in both lists above ids present in one", () => {
    const ids = fuseRankedIds([
      ["x", "shared", "y"],
      ["z", "shared", "w"],
    ]);
    expect(ids[0]).toBe("shared");
  });

  it("merges two ranked lists deterministically regardless of call count", () => {
    const keyword = ["a", "b", "c", "d"];
    const vector = ["c", "a", "e", "f"];
    const first = fuseRankedIds([keyword, vector]);
    const second = fuseRankedIds([keyword, vector]);
    expect(first).toEqual(second);
    expect(first).toEqual(["a", "c", "b", "e", "d", "f"]);
  });

  it("breaks exact score ties by best rank then first appearance", () => {
    // b and c both score 1/(k+2); a and d both 1/(k+1)
    expect(fuseRankedIds([["a", "b"], ["d", "c"]])).toEqual(["a", "d", "b", "c"]);
  });

  it("counts a duplicated id within a single list only once, at its best rank", () => {
    const [top] = reciprocalRankFusion([["a", "a", "b"]], 0);
    expect(top).toEqual({ id: "a", score: 1 });
  });

  it("returns an empty array for empty input", () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });

  it("truncates to the requested limit", () => {
    expect(fuseRankedIds([["a", "b", "c"]], 2)).toEqual(["a", "b"]);
  });

  it("rejects an invalid k", () => {
    expect(() => reciprocalRankFusion([["a"]], -1)).toThrow(RangeError);
    expect(() => reciprocalRankFusion([["a"]], Number.NaN)).toThrow(RangeError);
  });

  it("weights each list's contribution (weighted RRF)", () => {
    const [top] = reciprocalRankFusion([["a"], ["a"]], 10, [1, 2]);
    expect(top.score).toBeCloseTo(1 / 11 + 2 / 11, 10);
    // Equal ranks: the heavier list's id wins.
    expect(fuseRankedIds([["k"], ["v"]], undefined, 60, [1, 2])).toEqual(["v", "k"]);
    expect(fuseRankedIds([["k"], ["v"]], undefined, 60, [2, 1])).toEqual(["k", "v"]);
  });

  it("treats missing weights as 1 and rejects invalid ones", () => {
    expect(fuseRankedIds([["a", "b"], ["d", "c"]], undefined, 60, [1])).toEqual(["a", "d", "b", "c"]);
    expect(() => reciprocalRankFusion([["a"]], 60, [-1])).toThrow(RangeError);
    expect(() => reciprocalRankFusion([["a"]], 60, [Number.NaN])).toThrow(RangeError);
  });

  it("exposes valid production fusion settings", () => {
    expect(HYBRID_FUSION.rrfK).toBeGreaterThanOrEqual(0);
    expect(HYBRID_FUSION.vectorWeight).toBeGreaterThan(0);
    expect(HYBRID_FUSION.keywordCandidates).toBeGreaterThan(0);
    expect(HYBRID_FUSION.vectorCandidates).toBeGreaterThan(0);
  });
});
