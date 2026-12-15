import {
  CHUNKING_QUEUE,
  type ChunkingJobData,
  DOCUMENT_PARSING_QUEUE,
  type DocumentParsingJobData,
  PIPELINE_JOB_OPTIONS,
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
  defaultJobOptions: PIPELINE_JOB_OPTIONS,
});

export const chunkingQueue = new Queue<ChunkingJobData, void, string>(
  CHUNKING_QUEUE,
  {
    // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection options compatibility
    connection: redisConnection as any,
    defaultJobOptions: PIPELINE_JOB_OPTIONS,
  },
);
