import {
  type ConsolidationJobData,
  consolidationJobId,
  type DreamingConfig,
} from "@whimsync/core";
import type { Queue } from "bullmq";
import { countPendingDreamChunks, markDreamingQueued } from "./dreamProgress";

/**
 * Inactivity delay before a source's dynamic consolidation runs: short once
 * the buffer is large (a bulk upload), long while a conversation trickles in.
 */
export function dynamicDelayMs(
  pendingChunks: number,
  schedule: DreamingConfig["schedule"],
): number {
  return pendingChunks >= schedule.largeBufferThreshold
    ? schedule.largeBufferDelayMs
    : schedule.smallBufferDelayMs;
}

/**
 * Schedules consolidation of a source's pending chunks.
 * - instant: enqueued now.
 * - dynamic: one delayed job per source in BullMQ debounce mode (same
 *   deduplication id, `extend` + `replace`), so every new ingestion replaces
 *   the delayed job and restarts the inactivity timer.
 */
export async function scheduleConsolidation(
  queue: Queue<ConsolidationJobData, void, string>,
  data: ConsolidationJobData,
  schedule: DreamingConfig["schedule"],
): Promise<{ delayMs: number }> {
  let delayMs = 0;
  if (data.mode === "instant") {
    await queue.add("consolidate", data);
  } else {
    const pending = await countPendingDreamChunks(
      data.workspaceId,
      data.sourceId,
    );
    delayMs = dynamicDelayMs(pending, schedule);
    await queue.add("consolidate", data, {
      delay: delayMs,
      deduplication: {
        id: consolidationJobId(data.workspaceId, data.sourceId),
        ttl: Math.max(1, delayMs),
        extend: true,
        replace: true,
      },
    });
  }
  if (data.ingestionId) await markDreamingQueued(data.ingestionId);
  return { delayMs };
}
