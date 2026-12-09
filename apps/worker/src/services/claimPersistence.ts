import crypto from "node:crypto";
import type {
  CandidateClaim,
  CognitiveExtractionResult,
  ExtractedClaimWithEmbedding,
} from "@whimsync/core";
import { and, db, eq, isNotNull, schema, sql } from "@whimsync/db";
import { generateTextEmbeddingsBatch } from "./embeddingService";

/** SHA-256 of the trimmed, lowercased claim text (dedup key). */
export function claimContentHash(content: string): string {
  return crypto
    .createHash("sha256")
    .update(content.trim().toLowerCase())
    .digest("hex");
}

/** Parses an LLM-provided ISO date; anything unparseable becomes null. */
export function parseOccurredAt(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Nearest active claims in the workspace by cosine distance.
 * The predicate mirrors the partial HNSW index
 * (`status = 'active' AND embedding IS NOT NULL`) and the ORDER BY uses the
 * bare `<=>` expression so the planner can serve it from that index.
 */
export async function fetchCandidateClaims(params: {
  workspaceId: string;
  queryEmbedding: number[];
  limit?: number;
}): Promise<CandidateClaim[]> {
  const limit = params.limit ?? 10;
  const query = JSON.stringify(params.queryEmbedding);

  // Note: BM25/FTS search is slated for Phase 4 (Hybrid Retrieval).
  return db
    .select({
      id: schema.memoryClaims.id,
      content: schema.memoryClaims.content,
      kind: schema.memoryClaims.kind,
      recordedAt: schema.memoryClaims.recordedAt,
    })
    .from(schema.memoryClaims)
    .where(
      and(
        eq(schema.memoryClaims.workspaceId, params.workspaceId),
        eq(schema.memoryClaims.status, "active"),
        isNotNull(schema.memoryClaims.embedding),
      ),
    )
    .orderBy(sql`${schema.memoryClaims.embedding} <=> ${query}::vector`)
    .limit(limit);
}

/**
 * Embeds the proposed claims in one batch call and writes them as
 * `pending_review` rows of the source, with inline embeddings and the
 * source's metadata.
 */
export async function persistPendingClaims(params: {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  sourceMetadata: Record<string, unknown>;
  claims: CognitiveExtractionResult["claims"];
}): Promise<ExtractedClaimWithEmbedding[]> {
  if (params.claims.length === 0) {
    return [];
  }

  const embeddings = await generateTextEmbeddingsBatch(
    params.claims.map((c) => c.content),
  );

  const extractedClaims: ExtractedClaimWithEmbedding[] = params.claims.map(
    (claim, i) => ({
      id: crypto.randomUUID(),
      tempId: claim.tempId,
      content: claim.content,
      kind: claim.kind,
      confidence: claim.confidence,
      categories: claim.categories,
      contentHash: claimContentHash(claim.content),
      occurredAt: parseOccurredAt(claim.occurredAt),
      forgetAfter: parseOccurredAt(claim.forgetAfter),
      embedding: embeddings[i],
    }),
  );

  await db.insert(schema.memoryClaims).values(
    extractedClaims.map((claim) => ({
      id: claim.id,
      orgId: params.orgId,
      workspaceId: params.workspaceId,
      sourceId: params.sourceId,
      content: claim.content,
      kind: claim.kind,
      status: "pending_review" as const,
      confidence: claim.confidence,
      categories: claim.categories,
      contentHash: claim.contentHash,
      metadata: params.sourceMetadata,
      embedding: claim.embedding,
      occurredAt: claim.occurredAt,
    })),
  );

  return extractedClaims;
}
