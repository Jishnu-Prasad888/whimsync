import {
  CHUNKING_QUEUE,
  type ChunkingJobData,
  DOCUMENT_PARSING_QUEUE,
  type DocumentParsingJobData,
} from "@whimsync/core";
import { Queue } from "bullmq";
import { redisConnection } from "../config/redis";

export const documentParsingQueue = new Queue<
  DocumentParsingJobData,
  void,
  string
>(DOCUMENT_PARSING_QUEUE, {
  // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection options compatibility
  connection: redisConnection as any,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 2000,
    },
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail: { age: 604800 },
  },
});

export const chunkingQueue = new Queue<ChunkingJobData, void, string>(
  CHUNKING_QUEUE,
  {
    // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection options compatibility
    connection: redisConnection as any,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 2000,
      },
      removeOnComplete: { age: 86400, count: 1000 },
      removeOnFail: { age: 604800 },
    },
  },
);
