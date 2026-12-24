import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  asc,
  db,
  eq,
  getTableColumns,
  lockNextChunkIndex,
  schema,
} from "@whimsync/db";
import { chunkerRepository } from "../chunking/chunkerRepository";
import type { ChunkItem } from "../chunking/types";
import { claimPendingSpans } from "../services/dreamProgress";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;

async function seedQueuedIngestion(
  taskType: "memory" | "only_rag" = "memory",
  createdAt?: Date,
  target: WorkerTestScope = scope,
): Promise<string> {
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: target.orgId,
      workspaceId: target.workspaceId,
      sourceId: target.sourceId,
      sourceType: "inline_text",
      rawText: "placeholder",
      taskType,
      ...(createdAt ? { createdAt } : {}),
    })
    .returning({ id: schema.ingestions.id });
  return ingestion.id;
}

/** The ingestion's chunk rows in chunk order. */
function ingestionChunks(ingestionId: string) {
  return db
    .select({
      ...getTableColumns(schema.chunks),
      dreamStatus: schema.ingestionChunks.dreamStatus,
      dreamPendingAt: schema.ingestionChunks.dreamPendingAt,
    })
    .from(schema.chunks)
    .innerJoin(
      schema.ingestionChunks,
      eq(schema.ingestionChunks.chunkId, schema.chunks.id),
    )
    .where(eq(schema.ingestionChunks.ingestionId, ingestionId))
    .orderBy(asc(schema.chunks.chunkIndex));
}

/** Builds records for `chunks` and indexes them as the chunker does. */
async function indexChunks(
  ingestionId: string,
  chunks: ChunkItem[],
  target: WorkerTestScope = scope,
) {
  const chunkScope = { ...target, ingestionId };
  const records = chunkerRepository.buildRecords(chunkScope, chunks);
  await chunkerRepository.persistIndexedChunks({
    scope: chunkScope,
    insert: records,
    records: records.map((r) => ({
      id: r.id,
      embedding: Array(768).fill(0.2),
    })),
  });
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
    await indexChunks(ingestionId, [
      { text: "First chunk.", chunkStartOffset: 0, chunkEndOffset: 12 },
      // Unlocated chunk: placed directly after the previous one
      { text: "Rewritten.", chunkStartOffset: null, chunkEndOffset: null },
      { text: "Third.", chunkStartOffset: 30, chunkEndOffset: 36 },
    ]);

    const rows = await ingestionChunks(ingestionId);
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
    expect(rows.every((r) => r.dreamPendingAt !== null)).toBe(true);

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

  test("titles an untitled source from its first chunk, and never retitles it", async () => {
    const titled = await seedWorkerScope();
    const title = async () => {
      const [source] = await db
        .select({ title: schema.sources.title })
        .from(schema.sources)
        .where(eq(schema.sources.id, titled.sourceId));
      return source?.title;
    };
    try {
      await indexChunks(
        await seedQueuedIngestion("memory", undefined, titled),
        [{ text: "# Billing\n\nWe chose  Postgres." }, { text: "Later text." }],
        titled,
      );
      expect(await title()).toBe("Billing We chose Postgres.");

      await indexChunks(
        await seedQueuedIngestion("memory", undefined, titled),
        [{ text: "An appended turn." }],
        titled,
      );
      expect(await title()).toBe("Billing We chose Postgres.");

      // `replace` clears the content; a title the caller gave is kept
      await db
        .delete(schema.chunks)
        .where(eq(schema.chunks.sourceId, titled.sourceId));
      await db
        .update(schema.sources)
        .set({ title: "Given" })
        .where(eq(schema.sources.id, titled.sourceId));
      await indexChunks(
        await seedQueuedIngestion("memory", undefined, titled),
        [{ text: "Replacement text." }],
        titled,
      );
      expect(await title()).toBe("Given");
    } finally {
      await cleanupWorkerScopes([titled]);
    }
  });

  test("titles a source whose chunk the API already inserted (fast path)", async () => {
    const fast = await seedWorkerScope();
    try {
      const chunk = await seedChunk(fast, "A short inline note.");
      await db
        .update(schema.ingestions)
        .set({ status: "indexing" })
        .where(eq(schema.ingestions.id, chunk.ingestionId));
      await chunkerRepository.persistIndexedChunks({
        scope: { ...fast, ingestionId: chunk.ingestionId },
        records: [{ id: chunk.chunkId, embedding: Array(768).fill(0.2) }],
      });
      const [source] = await db
        .select({ title: schema.sources.title })
        .from(schema.sources)
        .where(eq(schema.sources.id, fast.sourceId));
      expect(source?.title).toBe("A short inline note.");
    } finally {
      await cleanupWorkerScopes([fast]);
    }
  });

  test("chunk_index continues across ingestions of one source", async () => {
    const first = await seedQueuedIngestion();
    await indexChunks(first, [{ text: "One." }, { text: "Two." }]);
    const second = await seedQueuedIngestion();
    await indexChunks(second, [{ text: "Three." }]);

    const [, last] = await ingestionChunks(first);
    const [next] = await ingestionChunks(second);
    expect(next.chunkIndex).toBe(last.chunkIndex + 1);
  });

  test("a second job for an already completed ingestion appends nothing", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(ingestionId, [{ text: "Once." }, { text: "Twice?" }]);
    // An overlapping job that passed the handler's check before the first
    // committed persists its own batch afterwards
    await indexChunks(ingestionId, [{ text: "Once." }, { text: "Twice?" }]);

    expect(await ingestionChunks(ingestionId)).toHaveLength(2);
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.totalChunks).toBe(2);
  });

  test("claims pending chunks in ingestion order, not chunk index order", async () => {
    // Drain what earlier tests left pending in this source
    await claimPendingSpans(scope.workspaceId, scope.sourceId);

    const earlier = await seedQueuedIngestion(
      "memory",
      new Date(Date.now() - 60_000),
    );
    const later = await seedQueuedIngestion("memory", new Date());
    // The later ingestion finishes indexing first, so it takes lower indexes
    await indexChunks(later, [{ text: "Later update." }]);
    await indexChunks(earlier, [{ text: "Earlier text." }]);

    const claimed = await claimPendingSpans(scope.workspaceId, scope.sourceId);
    expect(claimed.map((c) => c.ingestionId)).toEqual([earlier, later]);
    expect(claimed[0].chunkIndex).toBeGreaterThan(claimed[1].chunkIndex);
  });

  test("only_rag ingestions skip dreaming", async () => {
    const ingestionId = await seedQueuedIngestion("only_rag");
    await indexChunks(ingestionId, [
      { text: "Only indexed.", chunkStartOffset: 0, chunkEndOffset: 13 },
    ]);

    const [row] = await ingestionChunks(ingestionId);
    expect(row.dreamStatus).toBe("skipped");
    expect(row.dreamPendingAt).toBeNull();
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("skipped");
  });

  test("pre-chunked ingestions embed the API's chunk rows in place", async () => {
    const ingestionId = await seedQueuedIngestion();
    const chunkScope = { ...scope, ingestionId };
    // Inserted out of order: loading must follow chunk_index
    const base = await db.transaction((tx) =>
      lockNextChunkIndex(tx, scope.sourceId),
    );
    for (const [offset, text] of [
      [1, "Second note."],
      [0, "First note."],
    ] as const) {
      const [chunk] = await db
        .insert(schema.chunks)
        .values({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          chunkIndex: base + offset,
          chunkStartOffset: 0,
          chunkEndOffset: text.length,
          rawText: text,
        })
        .returning({ id: schema.chunks.id });
      await db.insert(schema.ingestionChunks).values({
        sourceId: scope.sourceId,
        ingestionId,
        chunkId: chunk.id,
        chunkStartOffset: 0,
        chunkEndOffset: text.length,
        taskType: "memory",
        dreamStatus: "skipped",
      });
    }

    const existing = await chunkerRepository.loadIngestionChunks(ingestionId);
    expect(existing.map((c) => c.rawText)).toEqual([
      "First note.",
      "Second note.",
    ]);

    await chunkerRepository.persistIndexedChunks({
      scope: chunkScope,
      records: existing.map((c) => ({
        id: c.id,
        embedding: Array(768).fill(0.3),
      })),
    });

    const rows = await ingestionChunks(ingestionId);
    expect(rows.map((r) => r.id)).toEqual(existing.map((c) => c.id));
    for (const row of rows) {
      expect(row.embedding?.length).toBe(768);
      expect(row.status).toBe("completed");
      expect(row.dreamStatus).toBe("pending");
      expect(row.dreamPendingAt).not.toBeNull();
    }
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("pending");
    expect(ingestion.totalChunks).toBe(2);
  });

  test("an empty document completes with no chunks and skips dreaming", async () => {
    const ingestionId = await seedQueuedIngestion();

    await chunkerRepository.markCompletedEmpty(ingestionId);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("skipped");
    expect(ingestion.totalChunks).toBe(0);
    expect(ingestion.processedChunks).toBe(0);
    expect(ingestion.completedAt).not.toBeNull();
    expect(await ingestionChunks(ingestionId)).toEqual([]);
  });

  test("a dreaming schedule failure keeps the indexed ingestion searchable", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(ingestionId, [
      { text: "Indexed.", chunkStartOffset: 0, chunkEndOffset: 8 },
    ]);

    await chunkerRepository.markDreamingScheduleFailed(
      ingestionId,
      "queue unavailable",
    );

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("failed");
    expect(ingestion.errorMessage).toBe("queue unavailable");
    expect((await ingestionChunks(ingestionId))[0]?.status).toBe("completed");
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
