import { STORAGE_SWEEP_QUEUE } from "@whimsync/core";
import { storageService } from "@whimsync/core/services";
import { Queue, Worker } from "bullmq";
import { redisConnection } from "../config/redis";
import { sweepOrphanedArtifacts } from "../storage/storageSweep";

const HOUR_MS = 60 * 60 * 1000;
const SCHEDULER_ID = "storage-sweep";

/** How often the sweep runs; 0 disables it. */
const intervalMs = Number(process.env.STORAGE_SWEEP_INTERVAL_MS ?? 6 * HOUR_MS);
/** Objects younger than this are never swept. */
const graceMs = Number(process.env.STORAGE_SWEEP_GRACE_MS ?? HOUR_MS);

const storageSweepQueue = new Queue(STORAGE_SWEEP_QUEUE, {
  // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
  connection: redisConnection as any,
  defaultJobOptions: {
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
});

/**
 * BullMQ worker that deletes storage artifacts of deleted ingestions on a
 * schedule. Concurrency 1: overlapping sweeps would only repeat work.
 */
export const storageSweepWorker = new Worker(
  STORAGE_SWEEP_QUEUE,
  async () => {
    const started = Date.now();
    const result = await sweepOrphanedArtifacts({
      storage: storageService,
      graceMs,
    });
    console.log(
      `[StorageSweep] Done in ${Date.now() - started}ms: ${JSON.stringify(result)}`,
    );
  },
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    concurrency: 1,
  },
);

storageSweepWorker.on("failed", (job, err) => {
  console.error(`[StorageSweep] Sweep ${job?.id} failed:`, err);
});

storageSweepWorker.on("error", (err) => {
  console.error("[StorageSweep] Worker connection error:", err);
});

/**
 * Registers (or updates) the repeating sweep. Every worker replica calls this;
 * BullMQ keeps a single scheduler per ID, so sweeps are not duplicated.
 */
export async function scheduleStorageSweep(): Promise<void> {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    await storageSweepQueue.removeJobScheduler(SCHEDULER_ID);
    console.log("[StorageSweep] Disabled (STORAGE_SWEEP_INTERVAL_MS <= 0).");
    return;
  }
  await storageSweepQueue.upsertJobScheduler(
    SCHEDULER_ID,
    { every: intervalMs },
    { name: "sweep" },
  );
  console.log(
    `[StorageSweep] Scheduled every ${intervalMs}ms (grace ${graceMs}ms).`,
  );
}

export async function closeStorageSweepWorker(): Promise<void> {
  await storageSweepWorker.close();
  await storageSweepQueue.close();
}
