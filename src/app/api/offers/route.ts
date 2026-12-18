/**
 * GET /api/offers
 * Spec: specs/features/001-offer-listing.md + specs/api/openapi.yaml
 * Search: Atlas Search ($search aggregation) — spec 013
 *
 * Supported query params (all optional):
 *   bank           – filter by bank enum
 *   category       – filter by category enum
 *   offerType      – filter by offer type enum (percentage|cashback|bogo|...)
 *   minDiscount    – minimum discountPercentage (0-100)
 *   maxDiscount    – maximum discountPercentage (0-100)
 *   activeOn       – ISO date; only offers valid on this day
 *   activeFrom     – ISO date; start of validity overlap window
 *   activeTo       – ISO date; end of validity overlap window
 *   includeExpired – "true" to include expired offers
 *   q              – search: hybrid keyword + vector (RRF, spec 087 Stage 4) when a
 *                    query embedding is available, else Atlas Search keyword-only,
 *                    else regex fallback
 *   sort           – "latest" (default, createdAt desc) | "expiringSoon" (validUntil asc, within 3 days)
 *                    | "discountDesc" (discountPercentage desc, missing last, then createdAt desc — spec 097)
 *   page / limit   – pagination (default 1 / 20)
 */
import { NextRequest, NextResponse } from "next/server";
import type { PipelineStage } from "mongoose";
import { dbConnect } from "@/lib/db/connect";
import { OfferModel } from "@/lib/models/offer.model";
import { OfferQuerySchema } from "../../../../specs/data/offer.schema";
import { buildSortOrder } from "@/lib/offers/sortOrder";
import { buildActiveDateConditions } from "@/lib/offers/dateFilters";
import { OFFER_PUBLIC_PROJECTION } from "@/lib/offers/projection";
import { getQueryEmbedding } from "@/lib/search/queryEmbedding";
import { runHybridSearch } from "@/lib/search/hybridSearch";

export async function GET(request: NextRequest) {
  try {
    // Extract multi-value params with getAll() before building the object passed
    // to Zod.  Object.fromEntries() only captures the last value for repeated keys
    // (e.g. bank=hnb&bank=combank → { bank: 'combank' }), losing earlier values.
    const sp = request.nextUrl.searchParams;
    const banks     = sp.getAll("bank").filter(Boolean);
    const categories = sp.getAll("category").filter(Boolean);
    const offerTypes = sp.getAll("offerType").filter(Boolean);

    const searchParams = {
      ...Object.fromEntries(sp.entries()),
      ...(banks.length     ? { bank: banks }          : {}),
      ...(categories.length ? { category: categories } : {}),
      ...(offerTypes.length ? { offerType: offerTypes } : {}),
    };
    const parsed = OfferQuerySchema.safeParse(searchParams);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid query parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const {
      bank,
      category,
      offerType,
      minDiscount,
      maxDiscount,
      activeOn,
      activeFrom,
      activeTo,
      includeExpired,
      q,
      sort,
      page,
      limit,
    } = parsed.data;

    const t0 = Date.now();
    const conn = await dbConnect();
    const tConnect = Date.now() - t0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dbName = (conn as any)?.connection?.db?.databaseName ?? "unknown";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const collName = (OfferModel as any)?.collection?.name ?? "unknown";
    console.log(`[api/offers] using database: "${dbName}", collection: "${collName}"`);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const filter: Record<string, any> = {};

    // Expired filter (default: hide expired)
    if (!includeExpired) {
      filter.isExpired = false;
    }

    // Dimension filters — use $in so single-value and multi-value both work.
    if (bank?.length)      filter.bank      = bank.length === 1 ? bank[0]      : { $in: bank };
    if (category?.length)  filter.category  = category.length === 1 ? category[0]  : { $in: category };
    if (offerType?.length) filter.offerType = offerType.length === 1 ? offerType[0] : { $in: offerType };

    // Discount percentage range
    if (minDiscount !== undefined || maxDiscount !== undefined) {
      filter.discountPercentage = {};
      if (minDiscount !== undefined) filter.discountPercentage.$gte = minDiscount;
      if (maxDiscount !== undefined) filter.discountPercentage.$lte = maxDiscount;
    }

    // Date filtering — validity range plus the weekday rule's applicableDates
    // (spec 084), built by the shared helper also used by /similar.
    const dateConditions = buildActiveDateConditions({ activeOn, activeFrom, activeTo });
    if (dateConditions.length) filter.$and = dateConditions;

    // "Expiring Soon" sort: restrict to offers expiring within 3 days
    if (sort === "expiringSoon") {
      const now = new Date();
      const threeDaysFromNow = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
      filter.validUntil = {
        ...(filter.validUntil ?? {}),
        $gte: now,
        $lte: threeDaysFromNow,
      };
    }

    // Sort order: "expiringSoon" = validUntil asc, "latest" = createdAt desc,
    // "discountDesc" = discountPercentage desc then createdAt desc (spec 097).
    // _id is always appended as a deterministic tiebreaker so pagination is
    // stable even when many documents share the same createdAt timestamp
    // (e.g. after a bulk scrape run inserts dozens of offers in one second).
    const sortOrder = buildSortOrder(sort);

    const skip = (page - 1) * limit;

    const tQuery = Date.now();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let raw: any[];
    let total: number;

    if (q && q.trim()) {
      const term = q.trim();
      // Apply fuzzy matching only for terms long enough that typos are plausible
      const fuzzy = term.length >= 4 ? { maxEdits: 1 as const } : undefined;

      // Atlas Search compound query with weighted field boosting (spec 013)
      const searchStage = {
        $search: {
          index: "offers_search",
          compound: {
            should: [
              {
                text: {
                  query: term,
                  path: "title",
                  ...(fuzzy ? { fuzzy } : {}),
                  score: { boost: { value: 3 } },
                },
              },
              {
                text: {
                  query: term,
                  path: "merchant",
                  ...(fuzzy ? { fuzzy } : {}),
                  score: { boost: { value: 2 } },
                },
              },
              {
                text: {
                  query: term,
                  path: "description",
                  ...(fuzzy ? { fuzzy } : {}),
                  score: { boost: { value: 1 } },
                },
              },
            ],
            minimumShouldMatch: 1,
          },
        },
      };

      // Sort: Atlas Search score first (relevance), then tiebreak by sort preference.
      // Cast required: Mongoose's Meta type predates Atlas Search ("textScore"|"indexKey" only).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const searchSort = { score: { $meta: "searchScore" }, ...sortOrder } as any;

      // Hybrid search (spec 087 Stage 4): fuse keyword + vector hits when the
      // query can be embedded; any embedding/vector failure → keyword-only (AC7).
      const queryVector = await getQueryEmbedding(term).catch(() => null);

      try {
        const hybrid = queryVector
          ? await runHybridSearch({
              searchStage: searchStage as PipelineStage,
              filter,
              searchSort,
              queryVector,
              skip,
              limit,
            })
          : null;
        if (hybrid) {
          raw = hybrid.raw;
          total = hybrid.total;
          console.log(
            `[api/offers] hybrid search: ${hybrid.vectorHits} vector hits, ${hybrid.fused} fused, total ${hybrid.total}`,
          );
        } else {
          const [searchRaw, countResult] = await Promise.all([
            OfferModel.aggregate([
              searchStage,
              { $match: filter },
              { $sort: searchSort },
              { $skip: skip },
              { $limit: limit },
              { $project: { ...OFFER_PUBLIC_PROJECTION } },
            ]),
            OfferModel.aggregate([
              searchStage,
              { $match: filter },
              { $count: "total" },
            ]),
          ]);
          raw = searchRaw;
          total = (countResult as Array<{ total?: number }>)[0]?.total ?? 0;

          // Atlas Search can return 0 results when its index is stale (e.g. newly
          // inserted documents not yet indexed). Cross-check with regex and use
          // those results if they return more — this keeps search working even
          // when the Atlas index lags behind the collection.
          if (total === 0) {
            console.warn(
              "[api/offers] Atlas Search returned 0 results — cross-checking with regex fallback",
            );
            const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const regex = new RegExp(escaped, "i");
            const textClause = {
              $or: [{ title: regex }, { merchant: regex }, { description: regex }],
            };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { $or: existingOr, ...baseFilter } = filter as any;
            const fallbackFilter = existingOr
              ? { ...baseFilter, $and: [{ $or: existingOr }, textClause] }
              : { ...baseFilter, ...textClause };

            const [fallbackRaw, fallbackTotal] = await Promise.all([
              OfferModel.find(fallbackFilter).sort(sortOrder).skip(skip).limit(limit).select("-__v").lean(),
              OfferModel.countDocuments(fallbackFilter),
            ]);
            if (fallbackTotal > 0) {
              raw = fallbackRaw;
              total = fallbackTotal;
            }
          }
        }
      } catch (err) {
        // Atlas Search unavailable (index not built, non-Atlas cluster, network error, etc.)
        // Fall back to a case-insensitive regex search — works without any special index.
        // Previously only caught "index not found" errors which missed many real-world
        // failure modes (unsupported operator, wrong index name, cold-start errors).
        console.warn(
          "[api/offers] Atlas Search unavailable, falling back to regex search:",
          (err as Error).message,
        );
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(escaped, "i");
        const textClause = {
          $or: [{ title: regex }, { merchant: regex }, { description: regex }],
        };

        // Merge with existing filter, safely handling a pre-existing $or (e.g. from
        // date-range filters) by combining both conditions under $and.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { $or: existingOr, ...baseFilter } = filter as any;
        const fallbackFilter = existingOr
          ? { ...baseFilter, $and: [{ $or: existingOr }, textClause] }
          : { ...baseFilter, ...textClause };

        const [fallbackRaw, fallbackTotal] = await Promise.all([
          OfferModel.find(fallbackFilter).sort(sortOrder).skip(skip).limit(limit).select("-__v").lean(),
          OfferModel.countDocuments(fallbackFilter),
        ]);
        raw = fallbackRaw;
        total = fallbackTotal;
      }
    } else {
      // estimatedDocumentCount() reads collection metadata in O(1) but — unlike
      // countDocuments() — it ignores whatever filter is passed to it and always
      // counts every document in the collection. It's only accurate when `filter`
      // is truly empty (includeExpired=true with no other dimension filters); the
      // common isExpired-only case must use countDocuments(filter), otherwise total
      // (and therefore totalPages) is inflated by expired offers, causing the last
      // page to fall past the end of the actually-matching documents and render empty.
      const isSimpleFilter = Object.keys(filter).length === 0;

      const [findRaw, findTotal] = await Promise.all([
        OfferModel.find(filter)
          .sort(sortOrder)
          .skip(skip)
          .limit(limit)
          .select("-__v")
          .lean(),
        isSimpleFilter
          ? OfferModel.estimatedDocumentCount()
          : OfferModel.countDocuments(filter),
      ]);
      raw = findRaw;
      total = findTotal;
    }

    const data = raw.map((doc) => ({
      ...doc,
      _id: String(doc._id),
      scrapedAt: (doc.scrapedAt as Date | undefined)?.toISOString() ?? null,
      validFrom: (doc.validFrom as Date | undefined)?.toISOString() ?? null,
      validUntil: (doc.validUntil as Date | undefined)?.toISOString() ?? null,
      createdAt: (doc.createdAt as Date | undefined)?.toISOString() ?? null,
      updatedAt: (doc.updatedAt as Date | undefined)?.toISOString() ?? null,
    }));

    const tQueryMs = Date.now() - tQuery;
    const tTotalMs = Date.now() - t0;

    if (tTotalMs > 500) {
      console.warn(
        `[api/offers] SLOW ${tTotalMs}ms — connect:${tConnect}ms query:${tQueryMs}ms` +
        ` filter:${JSON.stringify(filter)} results:${raw.length}`
      );
    } else {
      console.log(`[api/offers] ${tTotalMs}ms (connect:${tConnect}ms query:${tQueryMs}ms) → ${raw.length} results`);
    }

    // Cache public (non-personalised) responses at the CDN edge for 60 s so
    // that repeat visitors to the same URL skip the DB entirely.  Search queries
    // and includeExpired requests are user-intent-specific — keep them private.
    const isPublicCacheable = !q && !includeExpired;
    const cacheHeader = isPublicCacheable
      ? "public, s-maxage=60, stale-while-revalidate=300"
      : "private, no-cache";

    return NextResponse.json(
      {
        data,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        _timing: { totalMs: tTotalMs, connectMs: tConnect, queryMs: tQueryMs },
      },
      { headers: { "Cache-Control": cacheHeader } },
    );
  } catch (err) {
    console.error("[api/offers] Error:", err);
    // Return 503 for DB configuration/connection errors so E2E tests can distinguish
    // "not available" (503) from genuine programming errors (500).
    const msg = String((err as Error).message ?? "");
    // 503 for known DB unavailability signals (missing config, Mongoose buffer timeout).
    // All other errors remain 500 so unit-test mocks like "DB connection failed" still
    // produce 500 as the tests expect.
    const isDbUnavailable =
      msg.includes("MONGODB_URI") ||
      msg.includes("buffering timed out") ||
      msg.includes("Server selection timed out");
    return NextResponse.json(
      { error: isDbUnavailable ? "Service unavailable" : "Internal server error" },
      { status: isDbUnavailable ? 503 : 500 },
    );
  }
}
