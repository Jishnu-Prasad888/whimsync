import { and, type Database, db, eq, schema, sql } from "@whimsync/db";

type Executor =
  | Database
  | Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Settles one chunk (`pending` -> `completed` | `failed`) and advances its
 * ingestion's counters. When every chunk is settled the ingestion becomes
 * `completed` (or `failed` if no chunk succeeded) and `completed_at` is set.
 *
 * Idempotent: only a chunk still `pending` is counted, so a retried job
 * cannot count the same chunk twice.
 */
async function settleChunk(
  executor: Executor,
  chunkId: string,
  outcome: "completed" | "failed",
  errorMessage: string | null,
): Promise<void> {
  const [chunk] = await executor
    .update(schema.chunks)
    .set({ status: outcome, errorMessage, updatedAt: new Date() })
    .where(
      and(eq(schema.chunks.id, chunkId), eq(schema.chunks.status, "pending")),
    )
    .returning({ ingestionId: schema.chunks.ingestionId });

  if (!chunk) {
    return;
  }

  const ingestions = schema.ingestions;
  const processed =
    outcome === "completed"
      ? sql`${ingestions.processedChunks} + 1`
      : ingestions.processedChunks;
  const failed =
    outcome === "failed"
      ? sql`${ingestions.failedChunks} + 1`
      : ingestions.failedChunks;
  const settled = sql`${processed} + ${failed} >= ${ingestions.totalChunks}`;

  await executor
    .update(ingestions)
    .set({
      processedChunks: processed,
      failedChunks: failed,
      status: sql`CASE
        WHEN ${settled} AND ${processed} = 0 THEN 'failed'::ingestion_status
        WHEN ${settled} THEN 'completed'::ingestion_status
        ELSE ${ingestions.status} END`,
      completedAt: sql`CASE WHEN ${settled} THEN now() ELSE ${ingestions.completedAt} END`,
      errorMessage: sql`CASE
        WHEN ${settled} AND ${processed} = 0 THEN ${errorMessage}::text
        ELSE ${ingestions.errorMessage} END`,
      updatedAt: new Date(),
    })
    .where(eq(ingestions.id, chunk.ingestionId));
}

/** Marks a chunk extracted; call inside the mutation transaction. */
export function markChunkCompleted(
  executor: Executor,
  chunkId: string,
): Promise<void> {
  return settleChunk(executor, chunkId, "completed", null);
}

/** Marks a chunk failed after its extraction job exhausted its retries. */
export function markChunkFailed(
  chunkId: string,
  errorMessage: string,
): Promise<void> {
  return settleChunk(db, chunkId, "failed", errorMessage);
}
