import crypto from "node:crypto";
import type {
  CandidateClaim,
  CognitiveExtractionResult,
  DreamingConfig,
  ExtractedClaimWithEmbedding,
} from "@whimsync/core";
import {
  and,
  db,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  schema,
  sql,
} from "@whimsync/db";
import { reciprocalRankFusion, retrievalSignals } from "../cognitive/retrieval";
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
 * Retrievable claims of the workspace: active and not past `forget_after`.
 * `status = 'active'` also matches the partial HNSW and BM25 indexes.
 */
function retrievable(workspaceId: string) {
  return and(
    eq(schema.memoryClaims.workspaceId, workspaceId),
    eq(schema.memoryClaims.status, "active"),
    or(
      isNull(schema.memoryClaims.forgetAfter),
      gt(schema.memoryClaims.forgetAfter, sql`now()`),
    ),
  );
}

const candidateColumns = {
  id: schema.memoryClaims.id,
  content: schema.memoryClaims.content,
  kind: schema.memoryClaims.kind,
  recordedAt: schema.memoryClaims.recordedAt,
};

/**
 * Nearest active claims by cosine distance. Repeats the partial HNSW
 * predicate and orders by the bare `<=>` expression so the index serves it.
 */
export async function vectorCandidateIds(params: {
  workspaceId: string;
  queryEmbedding: number[];
  limit: number;
}): Promise<string[]> {
  const query = JSON.stringify(params.queryEmbedding);
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        isNotNull(schema.memoryClaims.embedding),
      ),
    )
    .orderBy(sql`${schema.memoryClaims.embedding} <=> ${query}::vector`)
    .limit(params.limit);
  return rows.map((r) => r.id);
}

/** Active claims ranked by ParadeDB BM25 over `content`. */
export async function bm25CandidateIds(params: {
  workspaceId: string;
  queryText: string;
  limit: number;
}): Promise<string[]> {
  if (!params.queryText.trim()) return [];
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        sql`${schema.memoryClaims.content} @@@ pdb.match_disjunction(${params.queryText})`,
      ),
    )
    .orderBy(sql`pdb.score(${schema.memoryClaims.id}) DESC`)
    .limit(params.limit);
  return rows.map((r) => r.id);
}

/** The source's most recent active claims (same-thread earlier decisions). */
export async function recentSourceCandidateIds(params: {
  workspaceId: string;
  sourceId: string;
  limit: number;
}): Promise<string[]> {
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        eq(schema.memoryClaims.sourceId, params.sourceId),
      ),
    )
    .orderBy(desc(schema.memoryClaims.recordedAt))
    .limit(params.limit);
  return rows.map((r) => r.id);
}

/**
 * Candidate prior claims for one consolidation unit, per the retrieval
 * strategy: vector (HNSW), BM25 (ParadeDB), or both fused by reciprocal rank,
 * plus (`hybrid_recent`) the source's latest claims appended when missing.
 */
export async function fetchCandidateClaims(params: {
  workspaceId: string;
  sourceId: string;
  queryText: string;
  /** Required when the strategy uses the vector signal. */
  queryEmbedding?: number[];
  retrieval: DreamingConfig["retrieval"];
}): Promise<CandidateClaim[]> {
  const { retrieval } = params;
  if (retrieval.strategy === "none" || retrieval.topK === 0) return [];
  const signals = retrievalSignals(retrieval.strategy);
  if (signals.vector && !params.queryEmbedding) {
    throw new Error(
      `Retrieval strategy '${retrieval.strategy}' needs a query embedding.`,
    );
  }

  const [vectorIds, bm25Ids, recentIds] = await Promise.all([
    signals.vector && params.queryEmbedding
      ? vectorCandidateIds({
          workspaceId: params.workspaceId,
          queryEmbedding: params.queryEmbedding,
          limit: retrieval.topK,
        })
      : [],
    signals.bm25
      ? bm25CandidateIds({
          workspaceId: params.workspaceId,
          queryText: params.queryText,
          limit: retrieval.topK,
        })
      : [],
    signals.recent && retrieval.recentK > 0
      ? recentSourceCandidateIds({
          workspaceId: params.workspaceId,
          sourceId: params.sourceId,
          limit: retrieval.recentK,
        })
      : [],
  ]);

  const ids = reciprocalRankFusion(
    [vectorIds, bm25Ids].filter((l) => l.length > 0),
    { k: retrieval.rrfK, topK: retrieval.topK, pinned: recentIds },
  );
  if (ids.length === 0) return [];

  const rows = await db
    .select(candidateColumns)
    .from(schema.memoryClaims)
    .where(inArray(schema.memoryClaims.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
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
      forgetAfter: claim.forgetAfter,
    })),
  );

  return extractedClaims;
}
