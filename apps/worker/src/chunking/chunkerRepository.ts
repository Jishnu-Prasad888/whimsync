import type { IngestionJobScope } from "@whimsync/core";
import { asc, db, eq, schema } from "@whimsync/db";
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
        dreamingStatus: "skipped",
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
   * Marks Stage 4 scheduling as failed after chunk indexing already succeeded,
   * preserving `status = 'completed'` so chunks remain searchable.
   */
  async markDreamingScheduleFailed(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void> {
    await db
      .update(schema.ingestions)
      .set({
        dreamingStatus: "failed",
        errorMessage,
        updatedAt: new Date(),
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /** Status, task type and dreaming mode chosen at ingestion time. */
  async getIngestionSettings(ingestionId: string) {
    const [row] = await db
      .select({
        status: schema.ingestions.status,
        taskType: schema.ingestions.taskType,
        dreaming: schema.ingestions.dreaming,
      })
      .from(schema.ingestions)
      .where(eq(schema.ingestions.id, ingestionId))
      .limit(1);
    if (!row) throw new Error(`Ingestion not found: ${ingestionId}`);
    return row;
  }

  /** Chunks the API already inserted for this ingestion (inline fast path). */
  async loadIngestionChunks(ingestionId: string) {
    return db
      .select({ id: schema.chunks.id, rawText: schema.chunks.rawText })
      .from(schema.chunks)
      .where(eq(schema.chunks.ingestionId, ingestionId))
      .orderBy(asc(schema.chunks.chunkIndex));
  }

  /**
   * Builds chunk records with monotonic, non-null offsets. A chunk without
   * offsets (a caller that skipped calculateChunkOffsets) is placed after the
   * previous chunk and flagged `offsetsApproximate`.
   */
  buildRecords(
    scope: IngestionJobScope,
    chunks: ChunkItem[],
  ): InsertedChunkRecord[] {
    let previousEnd = 0;
    return chunks.map((chunk, index) => {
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
  }

  /**
   * One transaction that makes the ingestion searchable:
   * 1. inserts the chunk records with their embeddings (unless `existing`,
   *    the fast path, where the rows exist and only get embeddings),
   * 2. marks chunks indexed (`status = completed`) with `dream_status`
   *    `pending` (memory) or `skipped` (only_rag),
   * 3. completes the ingestion (`status = completed`, all chunks processed)
   *    with `dreaming_status` `pending` or `skipped`, and stamps the source's
   *    `last_ingested_at`.
   */
  async persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    taskType: "memory" | "only_rag";
  }): Promise<void> {
    const { scope, records, insert, taskType } = params;
    const dream: "skipped" | "pending" =
      taskType === "only_rag" ? "skipped" : "pending";
    const now = new Date();
    const embeddings = new Map(records.map((r) => [r.id, r.embedding]));

    await db.transaction(async (tx) => {
      if (insert) {
        if (insert.length) {
          await tx.insert(schema.chunks).values(
            insert.map((r) => ({
              ...r,
              embedding: embeddings.get(r.id),
              status: "completed" as const,
              dreamStatus: dream,
            })),
          );
        }
      } else {
        for (const record of records) {
          await tx
            .update(schema.chunks)
            .set({
              embedding: record.embedding,
              status: "completed",
              dreamStatus: dream,
              updatedAt: now,
            })
            .where(eq(schema.chunks.id, record.id));
        }
      }
      await tx
        .update(schema.ingestions)
        .set({
          status: "completed",
          totalChunks: records.length,
          processedChunks: records.length,
          failedChunks: 0,
          dreamingStatus: dream,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
      await tx
        .update(schema.sources)
        .set({ lastIngestedAt: now })
        .where(eq(schema.sources.id, scope.sourceId));
    });
  }
}

export const chunkerRepository = new ChunkerRepository();
