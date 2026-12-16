/**
 * GET /api/offers/[id]/similar
 * Spec: specs/features/046-offer-detail-page.md
 *       specs/features/087-offer-embeddings-semantic-search-rag.md (Stage 3, AC5, AC14, AC16)
 *
 * Semantic first: when the source offer has an embedding from the current
 * profile, returns its nearest non-expired neighbours from any bank/category
 * via Atlas Vector Search. Category matching (spec 046) is the fallback — used
 * when the source has no (current) embedding, when `$vectorSearch` throws, and
 * to top up when fewer than `limit` neighbours clear the minimum score.
 *
 * Category matching returns offers sharing the source offer's category, whose
 * validity window overlaps the source offer's window. Both paths exclude the
 * source offer itself and expired offers, and never return `embedding`.
 *
 * Response 200: { data: Offer[] }
 * Response 400: { error: "Invalid id" }        — malformed ObjectId
 * Response 404: { error: "Offer not found" }   — valid id but source offer doesn't exist
 */
import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db/connect";
import { OfferModel } from "@/lib/models/offer.model";
import mongoose from "mongoose";
import { buildOverlapConditions } from "@/lib/offers/dateFilters";
import { EMBEDDING_DIMS, EMBEDDING_PROFILE_ID } from "@/lib/ai/embeddingProfile";
import { vectorSearchOffers } from "@/lib/search/vectorSearch";

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 20;

function parseLimit(raw: string | null): number {
  if (!raw) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.trunc(n), MAX_LIMIT);
}

interface SourceOffer {
  category: string;
  validFrom?: Date | null;
  validUntil?: Date | null;
  embedding?: number[];
  embeddingModel?: string;
  embeddingDims?: number;
}

/** The source vector, only if it was made by the current profile (never compare across profiles). */
function currentProfileVector(source: SourceOffer): number[] | null {
  const v = source.embedding;
  if (!Array.isArray(v) || v.length !== EMBEDDING_DIMS) return null;
  if (source.embeddingModel !== EMBEDDING_PROFILE_ID || source.embeddingDims !== EMBEDDING_DIMS) return null;
  return v;
}

type Doc = Record<string, unknown> & { _id: unknown };

/** Nearest neighbours, or [] when there is no usable vector or the vector query fails. */
async function semanticNeighbours(id: string, source: SourceOffer, limit: number): Promise<Doc[]> {
  const queryVector = currentProfileVector(source);
  if (!queryVector) return [];
  try {
    const hits = await vectorSearchOffers({ queryVector, limit, excludeIds: [id] });
    // Belt and braces for AC5: the pipeline already filters these.
    return hits.filter((h) => String(h._id) !== id && h.isExpired !== true);
  } catch (err) {
    console.warn("[api/offers/[id]/similar] $vectorSearch failed, using category fallback:", err);
    return [];
  }
}

function serialise(doc: Doc) {
  // Strip internal / never-public fields (AC14).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { vectorScore, embedding, embedding_v2, __v, ...rest } = doc;
  return {
    ...rest,
    _id: String(doc._id),
    scrapedAt: (doc.scrapedAt as Date | undefined)?.toISOString() ?? null,
    validFrom: (doc.validFrom as Date | undefined)?.toISOString() ?? null,
    validUntil: (doc.validUntil as Date | undefined)?.toISOString() ?? null,
    createdAt: (doc.createdAt as Date | undefined)?.toISOString() ?? null,
    updatedAt: (doc.updatedAt as Date | undefined)?.toISOString() ?? null,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }

  const limit = parseLimit(request.nextUrl.searchParams.get("limit"));

  try {
    await dbConnect();

    const source = (await OfferModel.findById(id)
      .select("+embedding category validFrom validUntil embeddingModel embeddingDims")
      .lean()) as SourceOffer | null;

    if (!source) {
      return NextResponse.json({ error: "Offer not found" }, { status: 404 });
    }

    const semantic = await semanticNeighbours(id, source, limit);
    const remaining = limit - semantic.length;

    let fallback: Doc[] = [];
    if (remaining > 0) {
      const usedIds = semantic.map((d) => String(d._id));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const filter: Record<string, any> = {
        _id: usedIds.length ? { $nin: [id, ...usedIds] } : { $ne: id },
        category: source.category,
        isExpired: false,
      };

      // Overlap with the source offer's window, respecting candidates'
      // applicableDates (spec 084) — same shared builder as /api/offers.
      // Falls back to category-only matching when the source has no dates.
      const overlap = buildOverlapConditions(source.validFrom, source.validUntil);
      if (overlap.length) filter.$and = overlap;

      fallback = (await OfferModel.find(filter)
        .sort({ createdAt: -1 })
        .limit(remaining)
        .select("-__v")
        .lean()) as Doc[];
    }

    const data = [...semantic, ...fallback].map(serialise);

    return NextResponse.json({ data });
  } catch (err) {
    console.error("[api/offers/[id]/similar] Error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
