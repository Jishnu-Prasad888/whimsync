import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { CognitiveExtractionResult } from "@whimsync/core";

mock.module("../services/llmService", () => {
  return {
    executeStructuredExtraction:
      async (): Promise<CognitiveExtractionResult> => {
        return {
          claims: [
            {
              tempId: "claim_test_2",
              content:
                "Integration test memory episode for BullMQ queue worker.",
              kind: "fact",
              confidence: 1.0,
              categories: ["test"],
              occurredAt: null,
              forgetAfter: null,
            },
          ],
          memoryRelationships: [],
          entityRelationships: [],
          mutations: [],
          evidence: [
            {
              claimTempId: "claim_test_2",
              excerpt:
                "Integration test memory episode for BullMQ queue worker.",
            },
          ],
        };
      },
  };
});

mock.module("../services/embeddingService", () => {
  return {
    generateTextEmbedding: async (text: string): Promise<number[]> => {
      return Array(768).fill(0.5);
    },
    generateTextEmbeddingsBatch: async (
      texts: string[],
    ): Promise<number[][]> => {
      return texts.map(() => Array(768).fill(0.5));
    },
  };
});

import {
  CHUNK_EXTRACTION_QUEUE,
  type ChunkExtractionJobData,
} from "@whimsync/core";
import { Queue } from "bullmq";
import { redisConnection } from "../config/redis";
import {
  closeExtractionWorker,
  extractionWorker,
} from "../consumers/extractionConsumer";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;
let testProducerQueue: Queue<ChunkExtractionJobData, void, string>;

describe("BullMQ Consumer Integration (`extractionConsumer`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
    await extractionWorker.pause();
    testProducerQueue = new Queue<ChunkExtractionJobData, void, string>(
      CHUNK_EXTRACTION_QUEUE,
      {
        // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection options compatibility
        connection: redisConnection as any,
      },
    );
    await testProducerQueue.obliterate({ force: true });
    extractionWorker.resume();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
    await testProducerQueue.close();
    await closeExtractionWorker();
    await redisConnection.quit();
  });

  test("dequeues a chunk job from Redis, extracts it, and completes the ingestion", async () => {
    const jobPayload = await seedChunk(
      scope,
      "Integration test memory episode for BullMQ queue worker.",
    );

    // 1. Listen for the worker's "completed" event for this chunk
    const completedPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(
          new Error(
            `Timeout waiting for BullMQ completed event for ${jobPayload.chunkId}`,
          ),
        );
      }, 25000);

      extractionWorker.on("completed", (job) => {
        if (job.data.chunkId === jobPayload.chunkId) {
          clearTimeout(timeout);
          resolve(job);
        }
      });

      extractionWorker.on("failed", (job, err) => {
        if (job?.data?.chunkId === jobPayload.chunkId) {
          clearTimeout(timeout);
          reject(err);
        }
      });
    });

    // 2. Enqueue job into Redis via test producer
    await testProducerQueue.add("extract", jobPayload);

    // 3. Await worker completion and check ingestion progress
    expect(await completedPromise).toBeDefined();
    const ingestion = await getIngestion(jobPayload.ingestionId);
    expect(ingestion.status).toBe("completed");
  }, 30000);
});
