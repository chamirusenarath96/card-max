/**
 * Mongo sort spec for each `/api/offers` `sort` value — specs 001 + 097.
 */
import type { z } from "zod";
import type { SortSchema } from "../../../specs/data/offer.schema";

export type SortValue = z.infer<typeof SortSchema>;

/**
 * Returns the `$sort` / `.sort()` spec for a sort value. `_id` is always the
 * final tiebreaker so pagination stays stable across pages.
 *
 * `discountDesc` relies on MongoDB's BSON ordering: missing/null values sort
 * lowest, so in a descending sort offers without `discountPercentage` (bogo,
 * points, …) land after every offer that has one — including 0% (spec 097 AC3).
 */
export function buildSortOrder(sort: SortValue): Record<string, 1 | -1> {
  switch (sort) {
    case "expiringSoon":
      return { validUntil: 1, _id: 1 };
    case "discountDesc":
      return { discountPercentage: -1, createdAt: -1, _id: -1 };
    case "latest":
    default:
      return { createdAt: -1, _id: -1 };
  }
}
