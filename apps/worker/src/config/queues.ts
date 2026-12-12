import { CONSOLIDATION_QUEUE, type ConsolidationJobData } from "@whimsync/core";
import { Queue } from "bullmq";
import { redisConnection } from "./redis";

/** Producer for Stage 4 consolidation jobs (chunker and consolidation consumer). */
export const consolidationQueue = new Queue<ConsolidationJobData, void, string>(
  CONSOLIDATION_QUEUE,
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { age: 86400, count: 1000 },
      removeOnFail: { age: 604800 },
    },
  },
);
