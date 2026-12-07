import {
  CHUNK_EXTRACTION_QUEUE,
  type ChunkExtractionJobData,
} from "@whimsync/core";
import { type Job, Worker } from "bullmq";
import { extractChunkClaims } from "../cognitive/extractor";
import { redisConnection } from "../config/redis";
import { evaluateAndApplyMutations } from "../mutations/mutationEngine";
import { markChunkFailed } from "../services/ingestionProgress";

/**
 * Process individual chunk extraction jobs dequeued from Redis.
 */
async function processChunk(job: Job<ChunkExtractionJobData>): Promise<void> {
  const { chunkId, orgId, workspaceId, sourceId } = job.data;
  console.log(
    `[ExtractionConsumer] Processing job ${job.id} | chunk: ${chunkId} | org: ${orgId} | workspace: ${workspaceId} | source: ${sourceId}`,
  );

  const extractionPayload = await extractChunkClaims(job.data);
  await evaluateAndApplyMutations(extractionPayload);
}

/**
 * BullMQ Worker instance for the Chunk Extraction Queue.
 */
export const extractionWorker = new Worker<
  ChunkExtractionJobData,
  void,
  string
>(CHUNK_EXTRACTION_QUEUE, processChunk, {
  // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection compatibility
  connection: redisConnection as any,
  concurrency: 5, // Balanced for IO-bound LLM tasks across CPU cores
  lockDuration: 60000, // 60-second lock duration budget for extraction processing
});

// Structured Event Listeners for Observability
extractionWorker.on("active", (job) => {
  console.log(
    `[ExtractionWorker] Job active: ${job.id} (chunk: ${job.data.chunkId})`,
  );
});

extractionWorker.on("completed", (job) => {
  console.log(
    `[ExtractionWorker] Job completed: ${job.id} (chunk: ${job.data.chunkId})`,
  );
});

extractionWorker.on("failed", (job, err) => {
  console.error(
    `[ExtractionWorker] Job failed: ${job?.id} (chunk: ${job?.data?.chunkId}):`,
    err,
  );

  // Settle the chunk only once BullMQ has no retries left
  const attempts = job?.opts.attempts ?? 1;
  if (job && job.attemptsMade >= attempts) {
    markChunkFailed(job.data.chunkId, err.message).catch((dbErr) => {
      console.error(
        `[ExtractionWorker] Failed to mark chunk ${job.data.chunkId} as failed:`,
        dbErr,
      );
    });
  }
});

extractionWorker.on("error", (err) => {
  console.error("[ExtractionWorker] Worker connection error:", err);
});

extractionWorker.on("stalled", (jobId) => {
  console.warn(`[ExtractionWorker] Job stalled: ${jobId}`);
});

/**
 * Gracefully close the worker connection during process shutdown.
 */
export async function closeExtractionWorker(): Promise<void> {
  console.log("[ExtractionWorker] Closing worker connection...");
  await extractionWorker.close();
  console.log("[ExtractionWorker] Worker closed cleanly.");
}
