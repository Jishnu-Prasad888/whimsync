import type {
  ChunkExtractionJobData,
  CognitiveExtractionPayload,
} from "@whimsync/core";
import { and, db, eq, schema } from "@whimsync/db";
import {
  fetchCandidateClaims,
  persistPendingClaims,
} from "../services/claimPersistence";
import { generateTextEmbedding } from "../services/embeddingService";
import { executeStructuredExtraction } from "../services/llmService";

/**
 * Single-Call LLM Extraction Engine Seam
 *
 * 1. Verifies the chunk exists in its workspace and loads the source metadata.
 * 2. Generates the query embedding for the chunk text.
 * 3. Retrieves up to 10 active candidate prior claims in the workspace by vector similarity.
 * 4. Executes a single structured LLM call proposing new claims, edges, quintuplets, and mutations.
 * 5. Embeds each new claim and durably buffers it in Postgres (`status = pending_review`).
 */
export async function extractChunkClaims(
  data: ChunkExtractionJobData,
): Promise<CognitiveExtractionPayload> {
  const startTime = Date.now();

  // 1. Verify the chunk exists in this workspace and read its source metadata
  const [row] = await db
    .select({
      chunkId: schema.chunks.id,
      sourceMetadata: schema.sources.metadata,
    })
    .from(schema.chunks)
    .innerJoin(schema.sources, eq(schema.sources.id, schema.chunks.sourceId))
    .where(
      and(
        eq(schema.chunks.id, data.chunkId),
        eq(schema.chunks.workspaceId, data.workspaceId),
      ),
    )
    .limit(1);

  if (!row) {
    throw new Error(
      `Chunk not found in Postgres: ${data.chunkId} (org: ${data.orgId}, workspace: ${data.workspaceId})`,
    );
  }

  // 2. Generate vector embedding for incoming chunk text
  const queryEmbedding = await generateTextEmbedding(data.rawText);

  // 3. Retrieve up to 10 active candidate prior claims by vector similarity
  const candidateClaims = await fetchCandidateClaims({
    workspaceId: data.workspaceId,
    queryEmbedding,
    limit: 10,
  });

  // 4. Execute single structured LLM call
  const result = await executeStructuredExtraction(
    data.rawText,
    candidateClaims,
  );

  // 5. Embed new claims & durably write the `pending_review` buffer
  const extractedClaims = await persistPendingClaims({
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    sourceMetadata: row.sourceMetadata,
    claims: result.claims,
  });

  const elapsedMs = Date.now() - startTime;
  console.log(
    `[Extractor Seam] Extracted ${extractedClaims.length} claims and evaluated ${result.mutations.length} mutations for chunk ${data.chunkId} in ${elapsedMs}ms.`,
  );

  const evidenceWithOffsets = result.evidence.map((ev) => {
    const startOffset = data.rawText.indexOf(ev.excerpt);
    return {
      ...ev,
      startOffset: startOffset !== -1 ? startOffset : 0,
      endOffset: startOffset !== -1 ? startOffset + ev.excerpt.length : 0,
    };
  });

  // 6. Return typed payload for atomic transaction evaluation
  return {
    chunkId: data.chunkId,
    ingestionId: data.ingestionId,
    sourceId: data.sourceId,
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceMetadata: row.sourceMetadata,
    rawText: data.rawText,
    candidateClaims,
    extractedClaims,
    memoryRelationships: result.memoryRelationships,
    entityRelationships: result.entityRelationships,
    mutations: result.mutations,
    evidence: evidenceWithOffsets,
  };
}
