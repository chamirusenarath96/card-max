/**
 * Mongoose QueryEmbedding model — query-vector cache with a TTL.
 * Derived from specs/data/queryEmbedding.schema.ts.
 * Spec: specs/features/087-offer-embeddings-semantic-search-rag.md (§3, AC15)
 */
import mongoose, { Schema, model, models } from "mongoose";
import type { QueryEmbedding } from "../../../specs/data/queryEmbedding.schema";

/** Cached query vectors expire after 7 days (§3). */
export const QUERY_EMBEDDING_TTL_SECONDS = 7 * 24 * 60 * 60;

const QueryEmbeddingMongooseSchema = new Schema<QueryEmbedding>(
  {
    query: { type: String, required: true, maxlength: 500 },
    embeddingModel: { type: String, required: true },
    embeddingDims: { type: Number, required: true },
    embedding: { type: [Number], required: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
  },
  { versionKey: false },
);

QueryEmbeddingMongooseSchema.index(
  { query: 1, embeddingModel: 1, embeddingDims: 1 },
  { unique: true },
);
QueryEmbeddingMongooseSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: QUERY_EMBEDDING_TTL_SECONDS },
);

export const QueryEmbeddingModel =
  (models.QueryEmbedding as mongoose.Model<QueryEmbedding>) ??
  model<QueryEmbedding>("QueryEmbedding", QueryEmbeddingMongooseSchema);
