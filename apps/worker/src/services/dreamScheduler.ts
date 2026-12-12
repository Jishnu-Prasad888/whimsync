import {
  type ConsolidationJobData,
  consolidationJobId,
  type DreamingConfig,
  type DreamingMode,
} from "@whimsync/core";
import type { JobsOptions } from "bullmq";
import type { PendingDreamStats } from "./dreamProgress";

export interface ScheduledJobLike {
  id?: string;
  data: ConsolidationJobData;
  getState(): Promise<string>;
  promote(): Promise<void>;
  updateData(data: ConsolidationJobData): Promise<void>;
}

export interface ConsolidationQueueLike {
  add(
    name: string,
    data: ConsolidationJobData,
    opts?: JobsOptions,
  ): Promise<unknown>;
  getDeduplicationJobId(id: string): Promise<string | null | undefined>;
  getJob(jobId: string): Promise<ScheduledJobLike | null | undefined>;
  removeDeduplicationKey(id: string): Promise<number>;
}

export interface ScheduleDeps {
  getPendingStats: (
    workspaceId: string,
    sourceId: string,
  ) => Promise<PendingDreamStats>;
  markQueued: (ingestionId: string) => Promise<void>;
  now?: Date;
}

/**
 * Delay before a source's consolidation runs:
 * - `instant` or pending chunks reaching `flushChunkThreshold` /
 *   `flushTokenThreshold`: 0ms (flush now).
 * - Otherwise: `inactivityDelayMs`, clamped by `maxWaitMs` since the oldest
 *   pending chunk so a slow drip cannot reset the timer forever.
 */
export function computeScheduleDelayMs(
  params: {
    mode: DreamingMode;
    pending: Pick<
      PendingDreamStats,
      "count" | "approxTokens" | "oldestPendingAt"
    >;
    now?: Date;
  },
  schedule: DreamingConfig["schedule"],
): number {
  if (params.mode === "instant") return 0;
  const { pending } = params;
  if (
    pending.count >= schedule.flushChunkThreshold ||
    pending.approxTokens >= schedule.flushTokenThreshold
  ) {
    return 0;
  }
  const nowMs = (params.now ?? new Date()).getTime();
  const ageMs = pending.oldestPendingAt
    ? Math.max(0, nowMs - pending.oldestPendingAt.getTime())
    : 0;
  const remainingMaxWaitMs = Math.max(0, schedule.maxWaitMs - ageMs);
  return Math.min(schedule.inactivityDelayMs, remainingMaxWaitMs);
}

/**
 * Single-flight source consolidation scheduling using one deduplication key
 * (`dream:{workspaceId}:{sourceId}`):
 * - Immediate (`delayMs === 0`): promotes an existing delayed job or enqueues
 *   with simple deduplication (never spawns a parallel job alongside waiting/active).
 * - Delayed (`delayMs > 0`): replaces/extends the delayed job with the clamped
 *   delay unless an active/waiting run already owns the source.
 */
export async function scheduleConsolidation(
  queue: ConsolidationQueueLike,
  data: ConsolidationJobData,
  schedule: DreamingConfig["schedule"],
  deps: ScheduleDeps,
): Promise<{ delayMs: number; scheduled: boolean }> {
  const pending = await deps.getPendingStats(data.workspaceId, data.sourceId);

  if (pending.count === 0) {
    return { delayMs: 0, scheduled: false };
  }

  const effectiveMode: DreamingMode =
    data.mode === "instant" || pending.hasInstant ? "instant" : "dynamic";
  const delayMs = computeScheduleDelayMs(
    { mode: effectiveMode, pending, now: deps.now },
    schedule,
  );
  const nextData: ConsolidationJobData = { ...data, mode: effectiveMode };
  const dedupId = consolidationJobId(data.workspaceId, data.sourceId);

  const enqueueNow = async () => {
    await queue.add("consolidate", nextData, {
      deduplication: { id: dedupId },
    });
  };

  const existingJobId = await queue.getDeduplicationJobId(dedupId);
  const existingJob = existingJobId
    ? await queue.getJob(existingJobId)
    : undefined;
  const existingState = existingJob ? await existingJob.getState() : undefined;

  if (delayMs === 0) {
    if (existingJob && existingState === "delayed") {
      try {
        await existingJob.updateData({
          ...existingJob.data,
          ...nextData,
          ingestionId: nextData.ingestionId ?? existingJob.data.ingestionId,
        });
        await existingJob.promote();
      } catch {
        const stateAfter = await existingJob.getState();
        if (
          stateAfter !== "waiting" &&
          stateAfter !== "prioritized" &&
          stateAfter !== "active"
        ) {
          await queue.removeDeduplicationKey(dedupId);
          await enqueueNow();
        }
      }
    } else if (
      existingState !== "waiting" &&
      existingState !== "prioritized" &&
      existingState !== "active"
    ) {
      if (existingJobId) {
        await queue.removeDeduplicationKey(dedupId);
      }
      await enqueueNow();
    }
  } else if (
    existingState !== "waiting" &&
    existingState !== "prioritized" &&
    existingState !== "active"
  ) {
    if (existingJobId && existingState !== "delayed") {
      await queue.removeDeduplicationKey(dedupId);
    }
    await queue.add("consolidate", nextData, {
      delay: delayMs,
      deduplication: {
        id: dedupId,
        ttl: delayMs,
        extend: true,
        replace: true,
      },
    });
  }

  if (data.ingestionId) await deps.markQueued(data.ingestionId);
  return { delayMs, scheduled: true };
}
