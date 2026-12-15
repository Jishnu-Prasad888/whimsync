import type {
  ChunkingJobData,
  ConsolidationJobData,
  DreamingConfig,
  IngestionJobScope,
} from "@whimsync/core";
import type { Job } from "bullmq";
import type { ChunkItem, InsertedChunkRecord } from "../chunking/types";
import type { ConsolidationQueueLike } from "./dreamScheduler";
import { isFinalAttempt } from "./jobAttempts";

export interface ChunkerRepoLike {
  getIngestionSettings(ingestionId: string): Promise<{
    status: string;
    taskType: "memory" | "only_rag";
    dreaming: "dynamic" | "instant";
  }>;
  loadIngestionChunks(
    ingestionId: string,
  ): Promise<{ id: string; rawText: string }[]>;
  markStatusChunking(ingestionId: string): Promise<void>;
  markCompletedEmpty(ingestionId: string): Promise<void>;
  buildRecords(
    scope: IngestionJobScope,
    chunks: ChunkItem[],
  ): InsertedChunkRecord[];
  persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    taskType: "memory" | "only_rag";
  }): Promise<void>;
  markFailed(ingestionId: string, errorMessage: string): Promise<void>;
  markDreamingScheduleFailed(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void>;
}

export interface ChunkingHandlerDeps {
  repo: ChunkerRepoLike;
  getObjectAsString: (key: string) => Promise<string>;
  split: (
    text: string,
    options: { fileExtension?: string },
  ) => Promise<ChunkItem[]>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
  schedule: (
    queue: ConsolidationQueueLike,
    data: ConsolidationJobData,
    schedule: DreamingConfig["schedule"],
  ) => Promise<{ delayMs: number; scheduled: boolean }>;
  queue: ConsolidationQueueLike;
  scheduleConfig: DreamingConfig["schedule"];
}

/**
 * Handles one Stage 3 chunking & immediate indexing job.
 *
 * Skips splitting/embedding/inserting if the ingestion is already `completed`
 * so retries after a transient Stage 4 scheduling error never re-insert chunks.
 */
export async function handleChunkingJob(
  job: Pick<Job<ChunkingJobData>, "id" | "data" | "attemptsMade" | "opts">,
  deps: ChunkingHandlerDeps,
): Promise<void> {
  const {
    orgId,
    workspaceId,
    sourceId,
    ingestionId,
    sourceType,
    storageKey,
    rawTextInline,
    fileExtension,
    preChunked,
  } = job.data;
  const scope = { orgId, workspaceId, sourceId, ingestionId };

  console.log(
    `[ChunkerConsumer] Received job ${job.id} | ingestion=${ingestionId} | org=${orgId} | workspace=${workspaceId} | source=${sourceType} | ext=${fileExtension || "none"}${preChunked ? " | pre-chunked" : ""}`,
  );

  let indexed = false;

  try {
    const settings = await deps.repo.getIngestionSettings(ingestionId);
    indexed = settings.status === "completed";

    if (!indexed) {
      if (preChunked) {
        const existing = await deps.repo.loadIngestionChunks(ingestionId);
        if (existing.length === 0) {
          throw new Error("Pre-chunked ingestion has no existing chunks");
        }
        const embeddings = await deps.embedBatch(
          existing.map((c) => c.rawText),
        );
        await deps.repo.persistIndexedChunks({
          scope,
          records: existing.map((c, i) => ({
            id: c.id,
            embedding: embeddings[i] as number[],
          })),
          taskType: settings.taskType,
        });
      } else {
        await deps.repo.markStatusChunking(ingestionId);

        let sourceText = "";
        if (sourceType === "inline_text") {
          if (typeof rawTextInline !== "string") {
            throw new Error("Inline ingestion is missing raw text");
          }
          sourceText = rawTextInline;
        } else if (storageKey) {
          sourceText = await deps.getObjectAsString(storageKey);
        } else {
          throw new Error("File ingestion is missing a storage key");
        }

        if (!sourceText.trim()) {
          console.log(
            `[ChunkerConsumer] Ingestion ${ingestionId} is empty. Marking completed with 0 chunks.`,
          );
          await deps.repo.markCompletedEmpty(ingestionId);
          return;
        }

        const chunks = await deps.split(sourceText, { fileExtension });
        console.log(
          `[ChunkerConsumer] Split ${sourceText.length} characters into ${chunks.length} chunks for ingestion ${ingestionId}`,
        );
        if (chunks.length === 0) {
          await deps.repo.markCompletedEmpty(ingestionId);
          return;
        }

        const records = deps.repo.buildRecords(scope, chunks);
        const embeddings = await deps.embedBatch(records.map((r) => r.rawText));
        await deps.repo.persistIndexedChunks({
          scope,
          insert: records,
          records: records.map((r, i) => ({
            id: r.id,
            embedding: embeddings[i] as number[],
          })),
          taskType: settings.taskType,
        });
      }
      indexed = true;
    }

    if (settings.taskType === "memory") {
      const { delayMs } = await deps.schedule(
        deps.queue,
        { orgId, workspaceId, sourceId, ingestionId, mode: settings.dreaming },
        deps.scheduleConfig,
      );
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed; ${settings.dreaming} consolidation scheduled in ${delayMs}ms.`,
      );
    } else {
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed (only_rag, no dreaming).`,
      );
    }
  } catch (err) {
    console.error(
      `[ChunkerConsumer] Chunking failed for ingestion ${ingestionId} (attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1}):`,
      err,
    );
    if (!isFinalAttempt(job, err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (indexed) {
      await deps.repo
        .markDreamingScheduleFailed(ingestionId, message)
        .catch((dbErr) => {
          console.error(
            `[ChunkerConsumer] Failed to mark dreaming failed for ingestion ${ingestionId}:`,
            dbErr,
          );
        });
    } else {
      await deps.repo.markFailed(ingestionId, message).catch((dbErr) => {
        console.error(
          `[ChunkerConsumer] Failed to update ingestion ${ingestionId} to 'failed':`,
          dbErr,
        );
      });
    }
    throw err;
  }
}
