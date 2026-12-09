import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import crypto from "node:crypto";
import type { CognitiveExtractionResult } from "@whimsync/core";

mock.module("../services/llmService", () => {
  return {
    executeStructuredExtraction:
      async (): Promise<CognitiveExtractionResult> => {
        return {
          claims: [
            {
              tempId: "claim_test_1",
              content:
                "User prefers using Bun and TypeScript for high-performance backend systems.",
              kind: "preference",
              confidence: 1.0,
              categories: ["tech", "backend"],
              occurredAt: "2026-03-01",
              forgetAfter: null,
            },
          ],
          memoryRelationships: [],
          entityRelationships: [],
          mutations: [],
          evidence: [
            {
              claimTempId: "claim_test_1",
              excerpt:
                "User prefers using Bun and TypeScript for high-performance backend systems.",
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

import { db, eq, schema } from "@whimsync/db";
import { extractChunkClaims } from "../cognitive/extractor";
import {
  cleanupWorkerScopes,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const TEXT =
  "User prefers using Bun and TypeScript for high-performance backend systems.";
let scope: WorkerTestScope;

describe("Single-Call LLM Extraction Engine (`extractChunkClaims`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope({ team: "platform" });
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("extracts claims and buffers them as `pending_review` rows with inline 768-dim embeddings and source metadata", async () => {
    const jobData = await seedChunk(scope, TEXT);

    const payload = await extractChunkClaims(jobData);

    // Returned payload contract
    expect(payload.chunkId).toBe(jobData.chunkId);
    expect(payload.sourceMetadata).toEqual({ team: "platform" });
    expect(payload.extractedClaims.length).toBe(1);
    expect(payload.extractedClaims[0].embedding.length).toBe(768);

    // Durable `pending_review` buffer in Postgres
    const [claim] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, payload.extractedClaims[0].id));

    expect(claim.status).toBe("pending_review");
    expect(claim.sourceId).toBe(scope.sourceId);
    expect(claim.workspaceId).toBe(scope.workspaceId);
    expect(claim.metadata).toEqual({ team: "platform" });
    expect(claim.embedding?.length).toBe(768);
    expect(claim.occurredAt?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
  }, 30000);

  test("throws a descriptive error when the chunk does not exist in the workspace", async () => {
    const jobData = await seedChunk(scope, "Missing chunk test.");
    const missingChunkId = crypto.randomUUID();

    await expect(
      extractChunkClaims({ ...jobData, chunkId: missingChunkId }),
    ).rejects.toThrow(`Chunk not found in Postgres: ${missingChunkId}`);
  });
});
