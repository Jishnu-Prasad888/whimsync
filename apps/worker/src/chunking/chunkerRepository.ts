import type { IngestionJobScope } from "@whimsync/core";
import { db, eq, schema } from "@whimsync/db";
import type { ChunkItem, InsertedChunkRecord } from "./types";

/**
 * Data Access Repository for Chunking Pipeline.
 * Decouples database mutations from the BullMQ consumer lifecycle.
 */
export class ChunkerRepository {
  /**
   * Updates ingestion status to 'chunking'.
   */
  async markStatusChunking(ingestionId: string): Promise<void> {
    // Clears terminal fields left by an earlier attempt of the same job
    await db
      .update(schema.ingestions)
      .set({
        status: "chunking",
        errorMessage: null,
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Marks ingestion as completed with 0 chunks (empty document).
   */
  async markCompletedEmpty(ingestionId: string): Promise<void> {
    const now = new Date();
    await db
      .update(schema.ingestions)
      .set({
        status: "completed",
        totalChunks: 0,
        processedChunks: 0,
        failedChunks: 0,
        updatedAt: now,
        completedAt: now,
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Marks ingestion as failed and records the reason.
   */
  async markFailed(ingestionId: string, errorMessage: string): Promise<void> {
    const now = new Date();
    await db
      .update(schema.ingestions)
      .set({ status: "failed", errorMessage, updatedAt: now, completedAt: now })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Executes an atomic transaction:
   * 1. Batch inserts all chunks of the ingestion.
   * 2. Advances the ingestion to 'indexing' with total_chunks = N.
   *
   * Offsets come from calculateChunkOffsets. A chunk without offsets (a
   * caller that skipped it) is placed after the previous chunk and flagged
   * `offsetsApproximate`, keeping offsets monotonic and non-null.
   */
  async persistChunksAndAdvance(
    scope: IngestionJobScope,
    chunks: ChunkItem[],
  ): Promise<InsertedChunkRecord[]> {
    let previousEnd = 0;
    const records: InsertedChunkRecord[] = chunks.map((chunk, index) => {
      const located =
        chunk.chunkStartOffset != null && chunk.chunkEndOffset != null;
      const start = chunk.chunkStartOffset ?? previousEnd;
      const end = Math.max(
        start,
        chunk.chunkEndOffset ?? start + chunk.text.length,
      );
      previousEnd = end;
      return {
        id: crypto.randomUUID(),
        ...scope,
        rawText: chunk.text,
        chunkIndex: index,
        chunkStartOffset: start,
        chunkEndOffset: end,
        offsetsApproximate: !located || Boolean(chunk.offsetsApproximate),
        headingPath: chunk.headingPath || null,
      };
    });

    await db.transaction(async (tx) => {
      await tx.insert(schema.chunks).values(records);
      await tx
        .update(schema.ingestions)
        .set({
          status: "indexing",
          totalChunks: records.length,
          updatedAt: new Date(),
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
    });

    return records;
  }
}

export const chunkerRepository = new ChunkerRepository();
