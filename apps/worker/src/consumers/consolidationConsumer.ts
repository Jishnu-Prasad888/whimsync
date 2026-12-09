import {
  CONSOLIDATION_QUEUE,
  type ConsolidationJobData,
  consolidationJobId,
  resolveDreamingConfig,
} from "@whimsync/core";
import { type Job, Worker } from "bullmq";
import { runConsolidation } from "../cognitive/dreamRun";
import { consolidationQueue } from "../config/queues";
import { redisConnection } from "../config/redis";
import { countPendingDreamChunks } from "../services/dreamProgress";
import { scheduleConsolidation } from "../services/dreamScheduler";
import { isFinalAttempt } from "../services/jobAttempts";

/**
 * Stage 4 consolidation (dreaming) for one source per job.
 * After a successful run, chunks that arrived while it ran are scheduled again
 * (the run's debounce key may still be live, so it is cleared first).
 */
async function processConsolidation(
  job: Job<ConsolidationJobData>,
): Promise<void> {
  const { workspaceId, sourceId, mode } = job.data;
  console.log(
    `[ConsolidationConsumer] Job ${job.id} | source=${sourceId} | workspace=${workspaceId} | mode=${mode}`,
  );
  const config = resolveDreamingConfig(process.env);
  const finalAttempt = isFinalAttempt(job);

  const summary = await runConsolidation(job.data, { finalAttempt, config });
  console.log(
    `[ConsolidationConsumer] Source ${sourceId}: claimed=${summary.claimed} filtered=${summary.filtered} units=${summary.units} committed=${summary.committedUnits}`,
  );

  if ((await countPendingDreamChunks(workspaceId, sourceId)) > 0) {
    await consolidationQueue.removeDeduplicationKey(
      consolidationJobId(workspaceId, sourceId),
    );
    await scheduleConsolidation(
      consolidationQueue,
      { ...job.data, ingestionId: undefined },
      config.schedule,
    );
  }
}

export const consolidationWorker = new Worker<
  ConsolidationJobData,
  void,
  string
>(CONSOLIDATION_QUEUE, processConsolidation, {
  // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection compatibility
  connection: redisConnection as any,
  concurrency: 5,
  // A run covers a whole source: filter + one LLM call per unit
  lockDuration: 300_000,
});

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
