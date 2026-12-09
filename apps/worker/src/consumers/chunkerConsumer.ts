import {
  CHUNKING_QUEUE,
  type ChunkingJobData,
  resolveDreamingConfig,
} from "@whimsync/core";
import { storageService } from "@whimsync/core/services";
import { type Job, Worker } from "bullmq";
import { type ChunkItem, chunkerEngine, chunkerRepository } from "../chunking";
import { consolidationQueue } from "../config/queues";
import { redisConnection } from "../config/redis";
import { scheduleConsolidation } from "../services/dreamScheduler";
import { generateTextEmbeddingsBatch } from "../services/embeddingService";
import { isFinalAttempt } from "../services/jobAttempts";

/**
 * BullMQ Job Processor for Stage 3 Chunking & Immediate Indexing (no LLM).
 *
 * Flow:
 * 1. Update status -> 'chunking' via repository.
 * 2. Split the text (MinIO or inline) with chunkerEngine, or, for the inline
 *    fast path (`preChunked`), load the chunk the API already inserted.
 * 3. Embed every chunk (before any write, so a retry never half-persists).
 * 4. One transaction: chunks + embeddings, ingestion `completed` (chunks are
 *    searchable now), `dream_status` pending (memory) or skipped (only_rag).
 * 5. memory: schedule Stage 4 consolidation (instant or dynamic debounce).
 */
async function processChunking(job: Job<ChunkingJobData>): Promise<void> {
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

  try {
    const settings = await chunkerRepository.getIngestionSettings(ingestionId);

    if (preChunked) {
      const existing = await chunkerRepository.loadIngestionChunks(ingestionId);
      const embeddings = await generateTextEmbeddingsBatch(
        existing.map((c) => c.rawText),
      );
      await chunkerRepository.persistIndexedChunks({
        scope,
        records: existing.map((c, i) => ({
          id: c.id,
          embedding: embeddings[i] as number[],
        })),
        taskType: settings.taskType,
      });
    } else {
      // 1. Worker-driven state transition: update status to 'chunking'
      await chunkerRepository.markStatusChunking(ingestionId);

      // 2. Fetch Document Content
      let sourceText = "";
      if (sourceType === "inline_text") {
        sourceText = rawTextInline || "";
      } else if (storageKey) {
        sourceText = await storageService.getObjectAsString(storageKey);
      }

      if (!sourceText.trim()) {
        console.log(
          `[ChunkerConsumer] Ingestion ${ingestionId} is empty. Marking completed with 0 chunks.`,
        );
        await chunkerRepository.markCompletedEmpty(ingestionId);
        return;
      }

      // 3. Route, split, and compute offsets
      const chunks: ChunkItem[] = await chunkerEngine.process(sourceText, {
        fileExtension,
      });
      console.log(
        `[ChunkerConsumer] Split ${sourceText.length} characters into ${chunks.length} chunks for ingestion ${ingestionId}`,
      );
      if (chunks.length === 0) {
        await chunkerRepository.markCompletedEmpty(ingestionId);
        return;
      }

      // 4. Embed, then persist chunks and complete the ingestion atomically
      const records = chunkerRepository.buildRecords(scope, chunks);
      const embeddings = await generateTextEmbeddingsBatch(
        records.map((r) => r.rawText),
      );
      await chunkerRepository.persistIndexedChunks({
        scope,
        insert: records,
        records: records.map((r, i) => ({
          id: r.id,
          embedding: embeddings[i] as number[],
        })),
        taskType: settings.taskType,
      });
    }

    // 5. Hand off to Stage 4 (memory) or finish (only_rag)
    if (settings.taskType === "memory") {
      const { delayMs } = await scheduleConsolidation(
        consolidationQueue,
        { orgId, workspaceId, sourceId, ingestionId, mode: settings.dreaming },
        resolveDreamingConfig(process.env).schedule,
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
    // Retries keep the ingestion in flight; only the last attempt fails it
    if (!isFinalAttempt(job, err)) {
      throw err;
    }
    await chunkerRepository
      .markFailed(ingestionId, err instanceof Error ? err.message : String(err))
      .catch((dbErr) => {
        console.error(
          `[ChunkerConsumer] Failed to update ingestion ${ingestionId} to 'failed':`,
          dbErr,
        );
      });
    throw err;
  }
}

/**
 * BullMQ Worker instance for Chunking Queue.
 */
export const chunkerWorker = new Worker<ChunkingJobData, void, string>(
  CHUNKING_QUEUE,
  processChunking,
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    concurrency: 5,
  },
);

chunkerWorker.on("active", (job) => {
  console.log(
    `[ChunkerWorker] Job active: ${job.id} (ingestion: ${job.data.ingestionId})`,
  );
});

chunkerWorker.on("completed", (job) => {
  console.log(
    `[ChunkerWorker] Job completed: ${job?.id} (ingestion: ${job?.data?.ingestionId})`,
  );
});

chunkerWorker.on("failed", (job, err) => {
  console.error(
    `[ChunkerWorker] Job failed: ${job?.id} (ingestion: ${job?.data?.ingestionId}):`,
    err,
  );
});

chunkerWorker.on("error", (err) => {
  console.error("[ChunkerWorker] Worker connection error:", err);
});

export async function closeChunkerWorker(): Promise<void> {
  console.log("[ChunkerWorker] Closing worker connection...");
  await chunkerWorker.close();
  console.log("[ChunkerWorker] Worker closed cleanly.");
}
