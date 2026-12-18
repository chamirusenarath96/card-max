import { describe, it, expect } from "vitest";
import { buildSortOrder } from "./sortOrder";

/**
 * Minimal re-implementation of MongoDB's sort semantics for the fields used
 * here: missing/null sort lowest (BSON order), so they come LAST in a
 * descending sort. Mock-based approximation of AC3.
 * TODO: integration test needs real DB
 */
type Doc = { _id: string; discountPercentage?: number | null; createdAt: Date };

function mongoCompare(a: unknown, b: unknown): number {
  const isNil = (v: unknown) => v === undefined || v === null;
  if (isNil(a) && isNil(b)) return 0;
  if (isNil(a)) return -1;
  if (isNil(b)) return 1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function applySort(docs: Doc[], spec: Record<string, 1 | -1>): Doc[] {
  return [...docs].sort((x, y) => {
    for (const [field, dir] of Object.entries(spec)) {
      const c = mongoCompare(
        (x as Record<string, unknown>)[field],
        (y as Record<string, unknown>)[field],
      );
      if (c !== 0) return c * dir;
    }
    return 0;
  });
}

const d = (iso: string) => new Date(iso);

describe("buildSortOrder (specs 001 + 097)", () => {
  it("latest → createdAt desc, _id desc", () => {
    expect(buildSortOrder("latest")).toEqual({ createdAt: -1, _id: -1 });
  });

  it("expiringSoon → validUntil asc, _id asc", () => {
    expect(buildSortOrder("expiringSoon")).toEqual({ validUntil: 1, _id: 1 });
  });

  it("097 AC2 — discountDesc → discountPercentage desc, createdAt desc, _id desc (in that key order)", () => {
    const spec = buildSortOrder("discountDesc");
    expect(spec).toEqual({ discountPercentage: -1, createdAt: -1, _id: -1 });
    expect(Object.keys(spec)).toEqual(["discountPercentage", "createdAt", "_id"]);
  });

  it("097 AC2/AC3 — orders by discount desc, 0% after positives, missing/null last", () => {
    const docs: Doc[] = [
      { _id: "a", createdAt: d("2026-12-01") }, // bogo, no percentage
      { _id: "b", discountPercentage: 10, createdAt: d("2026-12-02") },
      { _id: "c", discountPercentage: 0, createdAt: d("2026-12-03") }, // installment 0%
      { _id: "d", discountPercentage: 45, createdAt: d("2026-12-04") },
      { _id: "e", discountPercentage: null, createdAt: d("2026-12-05") },
      { _id: "f", discountPercentage: 25, createdAt: d("2026-12-06") },
    ];
    const ids = applySort(docs, buildSortOrder("discountDesc")).map((x) => x._id);
    expect(ids).toEqual(["d", "f", "b", "c", "e", "a"]);
  });

  it("097 edge — equal percentages tie-break by createdAt desc", () => {
    const docs: Doc[] = [
      { _id: "old", discountPercentage: 20, createdAt: d("2026-11-01") },
      { _id: "new", discountPercentage: 20, createdAt: d("2026-12-01") },
    ];
    expect(applySort(docs, buildSortOrder("discountDesc")).map((x) => x._id)).toEqual(["new", "old"]);
  });

  it("097 edge — no offer has a percentage → falls back to createdAt desc", () => {
    const docs: Doc[] = [
      { _id: "x", createdAt: d("2026-10-01") },
      { _id: "y", createdAt: d("2026-12-01") },
      { _id: "z", createdAt: d("2026-11-01") },
    ];
    expect(applySort(docs, buildSortOrder("discountDesc")).map((x) => x._id)).toEqual(["y", "z", "x"]);
  });
});
