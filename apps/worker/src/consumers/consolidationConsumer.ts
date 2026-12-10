import {
  CONSOLIDATION_QUEUE,
  type ConsolidationJobData,
  resolveDreamingConfig,
} from "@whimsync/core";
import { Worker } from "bullmq";
import { runConsolidation } from "../cognitive/dreamRun";
import { consolidationQueue } from "../config/queues";
import { redisConnection } from "../config/redis";
import {
  CONSOLIDATION_LOCK_DURATION_MS,
  handleConsolidationJob,
} from "../services/consolidationHandler";
import { getPendingDreamStats } from "../services/dreamProgress";
import { scheduleConsolidation } from "../services/dreamScheduler";
import { acquireSourceLock } from "../services/sourceLock";

export const consolidationWorker = new Worker<
  ConsolidationJobData,
  void,
  string
>(
  CONSOLIDATION_QUEUE,
  (job, token) =>
    handleConsolidationJob(job, token, {
      acquireLock: (workspaceId, sourceId, ttlMs) =>
        acquireSourceLock(redisConnection, workspaceId, sourceId, ttlMs),
      run: runConsolidation,
      getPendingStats: getPendingDreamStats,
      schedule: scheduleConsolidation,
      queue: consolidationQueue,
      config: resolveDreamingConfig(process.env),
    }),
  {
    // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection compatibility
    connection: redisConnection as any,
    concurrency: 5,
    // A run covers a whole source: filter + one LLM call per unit
    lockDuration: CONSOLIDATION_LOCK_DURATION_MS,
  },
);

consolidationWorker.on("completed", (job) => {
  console.log(
    `[ConsolidationWorker] Job completed: ${job.id} (source: ${job.data.sourceId})`,
  );
});

consolidationWorker.on("failed", (job, err) => {
  console.error(
    `[ConsolidationWorker] Job failed: ${job?.id} (source: ${job?.data?.sourceId}):`,
    err,
  );
});

consolidationWorker.on("error", (err) => {
  console.error("[ConsolidationWorker] Worker connection error:", err);
});

consolidationWorker.on("stalled", (jobId) => {
  console.warn(`[ConsolidationWorker] Job stalled: ${jobId}`);
});

export async function closeConsolidationWorker(): Promise<void> {
  console.log("[ConsolidationWorker] Closing worker connection...");
  await consolidationWorker.close();
  await consolidationQueue.close();
  console.log("[ConsolidationWorker] Worker closed cleanly.");
}
