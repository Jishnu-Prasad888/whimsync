import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_DREAMING_CONFIG } from "@whimsync/core";
import { asc, db, eq, schema } from "@whimsync/db";
import { DelayedError } from "bullmq";
import { chunkerEngine, chunkerRepository } from "../chunking";
import { appendWaitMs } from "../chunking/appendPlan";
import { CHUNK_SIZE } from "../chunking/types";
import { handleChunkingJob } from "../services/chunkingHandler";
import {
  claimPendingSpans,
  getPendingDreamStats,
  releaseQueuedSpans,
} from "../services/dreamProgress";
import { computeScheduleDelayMs } from "../services/dreamScheduler";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;
let embedded: string[] = [];
let scheduled = 0;
// The dreaming mode each schedule call asked for
let modes: string[] = [];

interface IngestOptions {
  /** Upload as this file, kept in object storage, instead of inline text. */
  fileName?: string;
  cachedIngestionId?: string;
  /** Runs once the job has read its settings, before it plans the append. */
  beforePlan?: () => Promise<unknown>;
  /** Holds the embedding call back, as a slow provider would. */
  embedDelayMs?: number;
  /** Runs when the job reads earlier content back from object storage. */
  onStorageRead?: () => Promise<void>;
}

const stored = new Map<string, string>();
let storageReads = 0;

async function createIngestion(
  text: string,
  operation: "create" | "append" = "append",
  taskType: "memory" | "only_rag" = "memory",
  { fileName }: IngestOptions = {},
): Promise<string> {
  const key = fileName ? `test/${crypto.randomUUID()}/${fileName}` : null;
  if (key) stored.set(key, text);
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      sourceType: key ? "text_file" : "inline_text",
      rawText: key ? null : text,
      rawStorageKey: key,
      fileName,
      operation,
      taskType,
    })
    .returning({ id: schema.ingestions.id });
  return ingestion.id;
}

/** Runs an ingestion's chunking job, again whenever it defers, like the queue. */
async function runJob(
  ingestionId: string,
  text: string,
  {
    fileName,
    embedDelayMs,
    onStorageRead,
    cachedIngestionId,
    beforePlan,
  }: IngestOptions = {},
): Promise<string> {
  const extension = fileName
    ? fileName.slice(fileName.lastIndexOf("."))
    : ".txt";
  for (;;) {
    try {
      await handleChunkingJob(
        {
          id: ingestionId,
          data: {
            orgId: scope.orgId,
            workspaceId: scope.workspaceId,
            sourceId: scope.sourceId,
            ingestionId,
            sourceType: "inline_text",
            rawTextInline: text,
            fileExtension: extension,
            cachedIngestionId,
          },
          attemptsMade: 0,
          opts: {},
        },
        {
          repo: beforePlan
            ? Object.assign(Object.create(chunkerRepository), {
                getAppendContext: async (sourceId: string) => {
                  await beforePlan();
                  return chunkerRepository.getAppendContext(sourceId);
                },
              })
            : chunkerRepository,
          getObjectAsString: async (key) => {
            storageReads++;
            await onStorageRead?.();
            return stored.get(key) ?? "";
          },
          split: (source, options) => chunkerEngine.process(source, options),
          embedBatch: async (texts) => {
            if (embedDelayMs) await Bun.sleep(embedDelayMs);
            embedded.push(...texts);
            return texts.map(() => Array(768).fill(0.1));
          },
          schedule: async (_queue, data) => {
            scheduled++;
            modes.push(data.mode);
            return { delayMs: 0, scheduled: true };
          },
          defer: async () => {
            throw new DelayedError();
          },
          queue: {} as never,
          scheduleConfig: {} as never,
        },
      );
      return ingestionId;
    } catch (err) {
      if (!(err instanceof DelayedError)) throw err;
      await Bun.sleep(10);
    }
  }
}

async function ingest(
  text: string,
  operation: "create" | "append" = "append",
  taskType: "memory" | "only_rag" = "memory",
  options: IngestOptions = {},
): Promise<string> {
  const id = await createIngestion(text, operation, taskType, options);
  return runJob(id, text, options);
}

const chunkRows = () =>
  db
    .select()
    .from(schema.chunks)
    .where(eq(schema.chunks.sourceId, scope.sourceId))
    .orderBy(asc(schema.chunks.chunkIndex));

const sourceRow = async () => {
  const [source] = await db
    .select()
    .from(schema.sources)
    .where(eq(schema.sources.id, scope.sourceId));
  return source;
};

const sliceRows = () =>
  db
    .select()
    .from(schema.ingestionChunks)
    .where(eq(schema.ingestionChunks.sourceId, scope.sourceId));

describe("Appending to a source", () => {
  beforeEach(async () => {
    scope = await seedWorkerScope();
    embedded = [];
    scheduled = 0;
    modes = [];
    storageReads = 0;
  });

  afterEach(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("merges a short append into the last chunk and re-embeds only it", async () => {
    await ingest("First turn.", "create");
    embedded = [];
    const second = await ingest("Second turn.");

    const chunks = await chunkRows();
    expect(chunks.map((c) => c.rawText)).toEqual(["First turn.\nSecond turn."]);
    expect(embedded).toEqual(["First turn.\nSecond turn."]);
    const slice = (await sliceRows()).find((s) => s.ingestionId === second);
    expect(
      chunks[0]?.rawText.slice(slice?.chunkStartOffset, slice?.chunkEndOffset),
    ).toBe("Second turn.");
    expect((await getIngestion(second)).totalChunks).toBe(1);
  });

  test("spills overflow into new chunks without exceeding CHUNK_SIZE", async () => {
    await ingest("Opening note.", "create");
    const long = await ingest("word ".repeat(600));

    const chunks = await chunkRows();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.rawText.length <= CHUNK_SIZE)).toBe(true);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    expect((await getIngestion(long)).totalChunks).toBe(chunks.length);
  });

  test("concurrent appends lose no text", async () => {
    await ingest("Start.", "create");
    const turns = ["Alpha.", "Bravo.", "Charlie.", "Delta."];
    await Promise.all(turns.map((turn) => ingest(turn)));

    const text = (await chunkRows()).map((c) => c.rawText).join("\n");
    expect(text.split("\n").sort()).toEqual(["Start.", ...turns].sort());
  });

  test("a repeat of the whole source writes nothing", async () => {
    await ingest("Line one.\nLine two.", "create");
    embedded = [];
    const repeat = await ingest("Line one.\r\nLine two.\n");

    expect(embedded).toEqual([]);
    expect(await chunkRows()).toHaveLength(1);
    expect(await sliceRows()).toHaveLength(1);
    expect((await getIngestion(repeat)).status).toBe("completed");
  });

  test("a memory repeat of only_rag content makes it pending for dreaming", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    expect(scheduled).toBe(0);
    await ingest("Reference text.");

    const [slice] = await sliceRows();
    expect(slice?.dreamStatus).toBe("pending");
    expect(slice?.taskType).toBe("memory");
    expect(slice?.dreamPendingAt).not.toBeNull();
    expect((await getIngestion(first)).dreamingStatus).toBe("pending");
    expect(scheduled).toBe(1);
  });

  describe("max-wait clock", () => {
    const { schedule } = DEFAULT_DREAMING_CONFIG;
    const old = () => new Date(Date.now() - schedule.maxWaitMs - 60_000);

    /** Delay the scheduler would pick for the source right now. */
    const delayMs = async () => {
      const pending = await getPendingDreamStats(
        scope.workspaceId,
        scope.sourceId,
      );
      expect(pending.count).toBeGreaterThan(0);
      return computeScheduleDelayMs({ mode: "dynamic", pending }, schedule);
    };

    /** Makes the source's chunk and slices older than `maxWaitMs`. */
    const age = async (
      slice: Partial<typeof schema.ingestionChunks.$inferInsert> = {},
    ) => {
      await db
        .update(schema.chunks)
        .set({ createdAt: old() })
        .where(eq(schema.chunks.sourceId, scope.sourceId));
      await db
        .update(schema.ingestionChunks)
        .set({ createdAt: old(), ...slice })
        .where(eq(schema.ingestionChunks.sourceId, scope.sourceId));
    };

    test("appending to an old, already dreamed chunk waits the full inactivity delay", async () => {
      await ingest("First turn.", "create");
      await age({ dreamPendingAt: old(), dreamStatus: "consolidated" });
      await ingest("Second turn.");

      expect(await chunkRows()).toHaveLength(1);
      expect(await delayMs()).toBe(schedule.inactivityDelayMs);
    });

    test("upgrading an old only_rag chunk waits the full inactivity delay", async () => {
      await ingest("Reference text.", "create", "only_rag");
      await age();
      await ingest("Reference text.");

      expect(await delayMs()).toBe(schedule.inactivityDelayMs);
    });

    test("a slow drip onto a pending chunk still flushes at maxWaitMs", async () => {
      await ingest("First turn.", "create");
      await age({ dreamPendingAt: old() });
      await ingest("Second turn.");

      expect(await delayMs()).toBe(0);
    });

    test("a pending slice without a clock counts from its creation", async () => {
      await ingest("First turn.", "create");
      await age({ dreamPendingAt: null });

      expect(await delayMs()).toBe(0);
    });

    test("releasing claimed slices for a retry keeps their clock", async () => {
      await ingest("First turn.", "create");
      const pendingSince = old();
      await age({ dreamPendingAt: pendingSince });
      const claimed = await claimPendingSpans(
        scope.workspaceId,
        scope.sourceId,
      );
      await releaseQueuedSpans(
        claimed.map((c) => c.id),
        "pending",
      );

      const [slice] = await sliceRows();
      expect(slice?.dreamStatus).toBe("pending");
      expect(slice?.dreamPendingAt).toEqual(pendingSince);
      expect(await delayMs()).toBe(0);
    });
  });

  const contents = async () =>
    (await chunkRows()).map((c) => c.rawText).join("\n");

  test("stores appends in the order sent, not the order they finish", async () => {
    await ingest("Start.", "create");
    const first = await createIngestion("sent first");
    const second = await createIngestion("sent second");

    await Promise.all([
      runJob(first, "sent first", { embedDelayMs: 50 }),
      runJob(second, "sent second"),
    ]);

    expect(await contents()).toBe("Start.\nsent first\nsent second");
  });

  test("an append waits for the create, so a later repeat of it is kept", async () => {
    const create = await createIngestion("alpha", "create");
    const append = await createIngestion("beta");
    await Promise.all([
      runJob(append, "beta"),
      runJob(create, "alpha", { embedDelayMs: 50 }),
    ]);

    await ingest("alpha");

    expect((await contents()).split("\n")).toEqual(["alpha", "beta", "alpha"]);
  });

  test("a repeat of everything appended so far writes nothing", async () => {
    await ingest("alpha", "create");
    await ingest("beta");
    await ingest("alpha\nbeta");

    expect(await contents()).toBe("alpha\nbeta");
  });

  test("does not re-read stored files to append to a source", async () => {
    await ingest("One.", "create", "memory", { fileName: "a.txt" });
    await ingest("Two.", "append", "memory", { fileName: "b.txt" });
    storageReads = 0;

    await ingest("A third, longer than the rest.");

    expect(storageReads).toBe(0);
  });

  test("keeps exact offsets for CRLF text that overflows the last chunk", async () => {
    await ingest("Opening note.", "create");
    const text = "word word word\r\n".repeat(300);
    const id = await ingest(text);

    const overflow = (await chunkRows()).slice(1);
    expect(overflow.length).toBeGreaterThan(0);
    for (const chunk of overflow) {
      expect(chunk.offsetsApproximate).toBe(false);
      expect(
        text.slice(chunk.chunkStartOffset, chunk.chunkEndOffset),
      ).toContain(chunk.rawText.slice(0, 40));
      expect(chunk.chunkStartOffset).toBeGreaterThan(0);
    }
    expect((await getIngestion(id)).status).toBe("completed");
  });

  test("a different text of the same length is appended, not taken for a repeat", async () => {
    await ingest("alpha", "create");
    await ingest("bravo");

    expect(await contents()).toBe("alpha\nbravo");
  });

  test("an uncached hash is read back once, then kept for later appends", async () => {
    await ingest("alpha", "create");
    // Appending leaves the hash unknown: it would need every earlier text
    await ingest("beta");
    expect((await sourceRow())?.contentHash).toBeNull();

    // Same length as the source, so its earlier text is read back to compare
    await ingest("gamma\ndelt");

    expect(await contents()).toBe("alpha\nbeta\ngamma\ndelt");
    const source = await sourceRow();
    expect(source?.contentHash).not.toBeNull();
    expect(source?.contentLength).toBe("alpha\nbeta\ngamma\ndelt".length);
  });

  test("a repeat whose ingestion was replaced meanwhile upgrades and schedules nothing", async () => {
    await ingest("Ref one.", "create", "only_rag", { fileName: "a.txt" });
    await ingest("Ref two.", "append", "only_rag", { fileName: "b.txt" });
    expect((await sourceRow())?.contentHash).toBeNull();

    const repeat = await createIngestion("Ref one.\nRef two.");
    let deleted = false;
    await runJob(repeat, "Ref one.\nRef two.", {
      // A `replace` deletes the source's ingestions while this one compares
      onStorageRead: async () => {
        if (deleted) return;
        deleted = true;
        await db
          .delete(schema.ingestions)
          .where(eq(schema.ingestions.id, repeat));
      },
    });

    expect(deleted).toBe(true);
    const slices = await sliceRows();
    expect(slices.length).toBeGreaterThan(0);
    expect(slices.every((s) => s.dreamStatus === "skipped")).toBe(true);
    expect(slices.every((s) => s.taskType === "only_rag")).toBe(true);
    expect(scheduled).toBe(0);
  });

  test("a memory repeat leaves a failed ingestion's only_rag slices out of dreaming", async () => {
    const indexed = await ingest("Reference text.", "create", "only_rag");
    // A fast-path only_rag create whose job was never enqueued
    const failed = await createIngestion(
      "Unindexed text.",
      "append",
      "only_rag",
    );
    await db
      .update(schema.ingestions)
      .set({ status: "failed" })
      .where(eq(schema.ingestions.id, failed));
    const [chunk] = await db
      .insert(schema.chunks)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        chunkIndex: 1,
        chunkEndOffset: 15,
        rawText: "Unindexed text.",
      })
      .returning({ id: schema.chunks.id });
    await db.insert(schema.ingestionChunks).values({
      sourceId: scope.sourceId,
      ingestionId: failed,
      chunkId: chunk.id,
      chunkStartOffset: 0,
      chunkEndOffset: 15,
      taskType: "only_rag",
      dreamStatus: "skipped",
    });

    const before = (await getIngestion(failed)).dreamingStatus;
    await ingest("Reference text.");

    const slices = await sliceRows();
    const byIngestion = (id: string) =>
      slices.find((s) => s.ingestionId === id);
    expect(byIngestion(indexed)?.dreamStatus).toBe("pending");
    expect(byIngestion(failed)?.dreamStatus).toBe("skipped");
    expect(byIngestion(failed)?.taskType).toBe("only_rag");
    expect((await getIngestion(failed)).dreamingStatus).toBe(before);
  });

  test("does not split inline JSON into a nearly full prose chunk", async () => {
    const prose = "word ".repeat(220).trim();
    await ingest(prose, "create");
    const json = JSON.stringify(
      {
        settings: Object.fromEntries(
          Array.from({ length: 30 }, (_, i) => [
            `key${i}`,
            `value number ${i}`,
          ]),
        ),
      },
      null,
      2,
    );
    await ingest(json);

    const chunks = await chunkRows();
    expect(chunks[0]?.rawText).toBe(prose);
    expect(chunks.slice(1).length).toBeGreaterThan(0);
    expect(chunks.slice(1).every((c) => !c.rawText.startsWith("word"))).toBe(
      true,
    );
  });

  test("does not merge prose into a chunk of a CSV file", async () => {
    await ingest("name,age\nAda,36", "create", "memory", {
      fileName: "people.csv",
    });
    await ingest("A note about Ada.");

    expect(await chunkRows()).toHaveLength(2);
  });

  test("reuses cached chunks and embeddings in another source", async () => {
    const text = "word ".repeat(600);
    const first = await ingest(text, "create");
    const original = await chunkRows();
    const donor = scope;
    scope = await seedWorkerScope();
    // Same workspace, different source
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId: donor.orgId, workspaceId: donor.workspaceId })
      .returning({ id: schema.sources.id });
    const other = scope;
    scope = { ...donor, sourceId: source.id };
    embedded = [];

    await ingest(text, "create", "memory", { cachedIngestionId: first });

    expect(embedded).toEqual([]);
    expect((await chunkRows()).map((c) => c.rawText)).toEqual(
      original.map((c) => c.rawText),
    );
    await cleanupWorkerScopes([other]);
    scope = donor;
  });

  test("does not reuse a chunk that also holds another ingestion's text", async () => {
    const first = await ingest("Shared opening.", "create");
    await ingest("Private follow-up.");

    expect(
      await chunkerRepository.loadReusableChunks(first, scope.workspaceId),
    ).toBeNull();
  });

  test("an upgrade job makes an indexed only_rag ingestion pending", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    const [ingestion] = await db
      .update(schema.ingestions)
      .set({ taskType: "memory" })
      .where(eq(schema.ingestions.id, first))
      .returning();
    expect(ingestion?.status).toBe("completed");

    await handleChunkingJob(
      {
        id: "upgrade",
        data: {
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          ingestionId: first,
          sourceType: "text_file",
          upgradeToMemory: true,
        },
        attemptsMade: 0,
        opts: {},
      },
      {
        repo: chunkerRepository,
        schedule: async () => {
          scheduled++;
          return { delayMs: 0, scheduled: true };
        },
        queue: {} as never,
        scheduleConfig: {} as never,
      } as never,
    );

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
    expect((await getIngestion(first)).dreamingStatus).toBe("pending");
    expect(scheduled).toBe(1);
  });

  const switchToMemory = (id: string) =>
    db
      .update(schema.ingestions)
      .set({ taskType: "memory" })
      .where(eq(schema.ingestions.id, id));

  const upgrade = (ingestionId: string, repo: object = chunkerRepository) =>
    handleChunkingJob(
      {
        id: "upgrade",
        data: {
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          ingestionId,
          sourceType: "text_file",
          upgradeToMemory: true,
        },
        attemptsMade: 0,
        opts: {},
      },
      {
        repo,
        schedule: async () => ({ delayMs: 0, scheduled: true }),
        queue: {},
        scheduleConfig: {},
      } as never,
    );

  test("honours a switch to memory made while a repeat is being indexed", async () => {
    await ingest("Reference text.", "create", "only_rag");
    const repeat = await createIngestion(
      "Reference text.",
      "append",
      "only_rag",
    );

    await runJob(repeat, "Reference text.", {
      beforePlan: () => switchToMemory(repeat),
    });

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
  });

  test("upgrading a repeat upgrades the content it repeated", async () => {
    await ingest("Reference text.", "create", "only_rag");
    const repeat = await ingest("Reference text.", "append", "only_rag");
    await switchToMemory(repeat);

    await upgrade(repeat);

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
  });

  test("a failed upgrade can be asked for again", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    await switchToMemory(first);
    const broken = Object.assign(Object.create(chunkerRepository), {
      upgradeIngestion: async () => {
        throw new Error("database gone");
      },
    });

    await expect(upgrade(first, broken)).rejects.toThrow("database gone");

    expect((await getIngestion(first)).taskType).toBe("only_rag");
  });

  const sliceOf = async (ingestionId: string) =>
    (await sliceRows()).find((s) => s.ingestionId === ingestionId);

  test("upgrading a repeat leaves content appended after it alone", async () => {
    const handbook = await ingest("Company handbook", "create", "only_rag");
    // Same text, different bytes: completes as a repeat
    const copy = await ingest("Company handbook\r\n", "append", "only_rag");
    expect((await getIngestion(copy)).totalChunks).toBe(0);
    const salaries = await ingest("Salary bands", "append", "only_rag");

    await switchToMemory(copy);
    await upgrade(copy);

    expect((await sliceOf(handbook))?.dreamStatus).toBe("pending");
    expect((await sliceOf(salaries))?.dreamStatus).toBe("skipped");
    expect((await sliceOf(salaries))?.taskType).toBe("only_rag");
  });

  test("upgrading an empty append upgrades nothing", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    const empty = await ingest("   ", "append", "only_rag");
    expect((await getIngestion(empty)).repeatedIngestionIds).toBeNull();

    await switchToMemory(empty);
    await upgrade(empty);

    expect((await sliceOf(first))?.dreamStatus).toBe("skipped");
  });

  test("an upgrade whose dreaming never scheduled can be retried", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    await switchToMemory(first);
    const failing = (attempt: number) =>
      handleChunkingJob(
        {
          id: "upgrade",
          data: {
            orgId: scope.orgId,
            workspaceId: scope.workspaceId,
            sourceId: scope.sourceId,
            ingestionId: first,
            sourceType: "text_file",
            upgradeToMemory: true,
          },
          attemptsMade: attempt,
          opts: { attempts: 1 },
        },
        {
          repo: chunkerRepository,
          schedule: async () => {
            throw new Error("redis down");
          },
          queue: {},
          scheduleConfig: {},
        } as never,
      );

    await expect(failing(0)).rejects.toThrow("redis down");

    // Still memory, dreaming failed: a `memory` re-upload queues it again
    const stalled = await getIngestion(first);
    expect(stalled.taskType).toBe("memory");
    expect(stalled.dreamingStatus).toBe("failed");
    expect((await sliceOf(first))?.dreamStatus).toBe("pending");
    await upgrade(first);
    expect((await sliceOf(first))?.dreamStatus).toBe("pending");
  });

  test("a failed upgrade that committed anyway keeps the task type", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    await switchToMemory(first);
    // The commit reaches Postgres, but the connection drops before the reply
    const flaky = Object.assign(Object.create(chunkerRepository), {
      upgradeIngestion: async (id: string) => {
        await chunkerRepository.upgradeIngestion(id);
        throw new Error("connection reset");
      },
    });

    await expect(upgrade(first, flaky)).rejects.toThrow("connection reset");

    const ingestion = await getIngestion(first);
    expect(ingestion.taskType).toBe("memory");
    expect(ingestion.dreamingStatus).toBe("failed");
    expect((await sliceOf(first))?.taskType).toBe("memory");
  });

  test("schedules with the dreaming mode a switch to memory set", async () => {
    await ingest("Opening.", "create", "only_rag");
    const append = await createIngestion("Follow-up.", "append", "only_rag");

    await runJob(append, "Follow-up.", {
      beforePlan: () =>
        db
          .update(schema.ingestions)
          .set({ taskType: "memory", dreaming: "instant" })
          .where(eq(schema.ingestions.id, append)),
    });

    expect(modes).toEqual(["instant"]);
  });

  test("cached prose chunks still fill the last chunk of an append", async () => {
    const donor = scope;
    const cachedFrom = await ingest("Short prose.", "create");
    // Same workspace, different source
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId: donor.orgId, workspaceId: donor.workspaceId })
      .returning({ id: schema.sources.id });
    scope = { ...donor, sourceId: source.id };
    await ingest("Intro.", "create");
    embedded = [];

    await ingest("Short prose.", "append", "memory", {
      cachedIngestionId: cachedFrom,
    });

    expect((await chunkRows()).map((c) => c.rawText)).toEqual([
      "Intro.\nShort prose.",
    ]);
    scope = donor;
  });
});

describe("Waiting for earlier appends", () => {
  beforeEach(async () => {
    scope = await seedWorkerScope();
  });

  afterEach(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("touches the waiting ingestion at most once a minute", async () => {
    const earlier = await createIngestion("first");
    const later = await createIngestion("second");
    const stamp = new Date(Date.now() - 30_000);
    await db
      .update(schema.ingestions)
      .set({ updatedAt: stamp })
      .where(eq(schema.ingestions.id, later));

    expect(
      await chunkerRepository.hasEarlierInFlight(scope.sourceId, later),
    ).toBe(true);
    expect((await getIngestion(later)).updatedAt).toEqual(stamp);

    await db
      .update(schema.ingestions)
      .set({ updatedAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.ingestions.id, later));
    await chunkerRepository.hasEarlierInFlight(scope.sourceId, later);
    expect((await getIngestion(later)).updatedAt.getTime()).toBeGreaterThan(
      Date.now() - 10_000,
    );
    expect(earlier).not.toBe(later);
  });

  test("backs off from one second to at most thirty", () => {
    const now = 1_000_000;
    expect(appendWaitMs(now, now)).toBe(1000);
    expect(appendWaitMs(now - 60_000, now)).toBe(6000);
    expect(appendWaitMs(now - 3_600_000, now)).toBe(30_000);
  });
});
