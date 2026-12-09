import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc, db, eq, schema } from "@whimsync/db";
import { chunkerRepository } from "../chunking/chunkerRepository";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;

async function seedQueuedIngestion(): Promise<string> {
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      sourceType: "inline_text",
      rawText: "placeholder",
    })
    .returning({ id: schema.ingestions.id });
  return ingestion.id;
}

describe("Chunker Repository (`chunkerRepository`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("persists embedded chunks with monotonic offsets and completes the ingestion (memory)", async () => {
    const ingestionId = await seedQueuedIngestion();
    const chunkScope = { ...scope, ingestionId };
    const records = chunkerRepository.buildRecords(chunkScope, [
      { text: "First chunk.", chunkStartOffset: 0, chunkEndOffset: 12 },
      // Unlocated chunk: placed directly after the previous one
      { text: "Rewritten.", chunkStartOffset: null, chunkEndOffset: null },
      { text: "Third.", chunkStartOffset: 30, chunkEndOffset: 36 },
    ]);

    await chunkerRepository.persistIndexedChunks({
      scope: chunkScope,
      insert: records,
      records: records.map((r) => ({
        id: r.id,
        embedding: Array(768).fill(0.2),
      })),
      taskType: "memory",
    });

    const rows = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.ingestionId, ingestionId))
      .orderBy(asc(schema.chunks.chunkIndex));
    expect(rows.map((r) => [r.chunkStartOffset, r.chunkEndOffset])).toEqual([
      [0, 12],
      [12, 22],
      [30, 36],
    ]);
    expect(rows.map((r) => r.offsetsApproximate)).toEqual([false, true, false]);
    expect(rows.every((r) => r.sourceId === scope.sourceId)).toBe(true);
    expect(rows.every((r) => r.embedding?.length === 768)).toBe(true);
    expect(
      rows.every(
        (r) => r.status === "completed" && r.dreamStatus === "pending",
      ),
    ).toBe(true);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("pending");
    expect(ingestion.totalChunks).toBe(3);
    expect(ingestion.processedChunks).toBe(3);

    const [source] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, scope.sourceId));
    expect(source.lastIngestedAt).not.toBeNull();
  });

  test("only_rag ingestions skip dreaming", async () => {
    const ingestionId = await seedQueuedIngestion();
    const chunkScope = { ...scope, ingestionId };
    const records = chunkerRepository.buildRecords(chunkScope, [
      { text: "Only indexed.", chunkStartOffset: 0, chunkEndOffset: 13 },
    ]);
    await chunkerRepository.persistIndexedChunks({
      scope: chunkScope,
      insert: records,
      records: records.map((r) => ({
        id: r.id,
        embedding: Array(768).fill(0.2),
      })),
      taskType: "only_rag",
    });

    const [row] = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.ingestionId, ingestionId));
    expect(row.dreamStatus).toBe("skipped");
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("skipped");
  });

  test("records the failure reason and completion time when chunking fails", async () => {
    const ingestionId = await seedQueuedIngestion();

    await chunkerRepository.markFailed(ingestionId, "storage unavailable");

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("failed");
    expect(ingestion.errorMessage).toBe("storage unavailable");
    expect(ingestion.completedAt).not.toBeNull();
  });

  test("a retry clears the failure left by an earlier attempt", async () => {
    const ingestionId = await seedQueuedIngestion();
    await chunkerRepository.markFailed(ingestionId, "transient");

    await chunkerRepository.markStatusChunking(ingestionId);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("chunking");
    expect(ingestion.errorMessage).toBeNull();
    expect(ingestion.completedAt).toBeNull();
  });
});
