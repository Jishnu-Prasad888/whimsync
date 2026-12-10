import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

mock.module("../services/embeddingService", () => ({
  generateTextEmbedding: async (): Promise<number[]> => Array(768).fill(0.4),
  generateTextEmbeddingsBatch: async (texts: string[]): Promise<number[][]> =>
    texts.map(() => Array(768).fill(0.4)),
}));

import {
  type CognitiveExtractionResult,
  DEFAULT_DREAMING_CONFIG,
  type DreamingConfig,
  mergeDreamingConfig,
} from "@whimsync/core";
import { db, eq, inArray, schema, sql } from "@whimsync/db";
import { runConsolidation } from "../cognitive/dreamRun";
import {
  claimContentHash,
  fetchCandidateClaims,
} from "../services/claimPersistence";
import { computeScheduleDelayMs } from "../services/dreamScheduler";
import type { JevCaller } from "../services/jevClient";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const CONFIG: DreamingConfig = mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, {
  // pgvector-only retrieval so the test runs without pg_search
  retrieval: { strategy: "vector", topK: 5 },
});

const NOISE = "Hey everyone, mic check, can you hear me?";
const QUESTION = "Should the billing ledger use Postgres or Mongo?";
const DECISION = "Definitely the first one, strict ACID matters most.";
const EXAM = "I have an exam tomorrow.";

/** Scores chunks by content: anything with "mic check" or QUESTION is noise. */
const fakeJev: JevCaller = async (req) => {
  const state = req.state as { chunks: string[] };
  return {
    answers: Object.fromEntries(
      Object.keys(req.questions).map((k) => {
        const idx = Number(k.replace("chunk_", ""));
        const text = state.chunks[idx];
        return [
          k,
          text?.includes("mic check") || text === QUESTION ? 0.1 : 0.9,
        ];
      }),
    ),
    inputTokens: 10,
    outputTokens: 0,
    model: "jev-test",
  };
};

function decisionResult(): CognitiveExtractionResult {
  return {
    claims: [
      {
        tempId: "c1",
        content: "Billing ledger uses PostgreSQL for strict ACID guarantees.",
        kind: "decision",
        confidence: 0.9,
        categories: ["billing"],
        occurredAt: null,
        forgetAfter: null,
      },
      {
        tempId: "c2",
        content: "User has an exam on 2026-12-11.",
        kind: "fact",
        confidence: 0.9,
        categories: [],
        occurredAt: null,
        forgetAfter: "2026-12-12T00:00:00Z",
      },
    ],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [],
    evidence: [
      { claimTempId: "c1", excerpt: "strict ACID matters most" },
      { claimTempId: "c2", excerpt: "exam tomorrow" },
    ],
  };
}

async function seedPendingChunks(
  scope: WorkerTestScope,
  texts: string[],
): Promise<{ ingestionId: string; chunkIds: string[] }> {
  return db.transaction(async (tx) => {
    const [ingestion] = await tx
      .insert(schema.ingestions)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        sourceType: "inline_text",
        rawText: texts.join("\n"),
        status: "completed",
        totalChunks: texts.length,
        processedChunks: texts.length,
        dreamingStatus: "queued",
      })
      .returning({ id: schema.ingestions.id });
    const rows = await tx
      .insert(schema.chunks)
      .values(
        texts.map((text, i) => ({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          ingestionId: ingestion.id,
          chunkIndex: i,
          chunkStartOffset: 0,
          chunkEndOffset: text.length,
          rawText: text,
          status: "completed" as const,
          dreamStatus: "pending" as const,
        })),
      )
      .returning({ id: schema.chunks.id });
    return { ingestionId: ingestion.id, chunkIds: rows.map((r) => r.id) };
  });
}

async function chunkRows(ids: string[]) {
  return db.select().from(schema.chunks).where(inArray(schema.chunks.id, ids));
}

let scope: WorkerTestScope;

describe("Consolidation run (`runConsolidation`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope({ team: "billing" });
    await db
      .update(schema.sources)
      .set({ title: "Choosing DB for billing ledger" })
      .where(eq(schema.sources.id, scope.sourceId));
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("filters noise, consolidates the rest and settles dreaming", async () => {
    const { ingestionId, chunkIds } = await seedPendingChunks(scope, [
      NOISE,
      QUESTION,
      DECISION,
      EXAM,
    ]);
    const seen: { prevContext?: string | null; topic?: string | null }[] = [];

    const summary = await runConsolidation(
      { ...scope, mode: "instant", ingestionId },
      {
        finalAttempt: false,
        config: CONFIG,
        deps: {
          jev: fakeJev,
          extract: async (_text, _candidates, options) => {
            seen.push(options);
            return decisionResult();
          },
        },
      },
    );

    expect(summary.claimed).toBe(4);
    expect(summary.filtered).toBe(2);
    expect(summary.committedUnits).toBe(1);
    expect(seen[0]?.topic).toBe("Choosing DB for billing ledger");
    expect(seen[0]?.prevContext).toBe(QUESTION);

    const rows = new Map((await chunkRows(chunkIds)).map((r) => [r.id, r]));
    const [noise, question, decision, exam] = chunkIds.map((id) =>
      rows.get(id),
    );
    expect(noise?.dreamStatus).toBe("filtered");
    expect(noise?.dreamScore).toBeCloseTo(0.1);
    expect(question?.dreamStatus).toBe("filtered");
    expect(decision?.dreamStatus).toBe("consolidated");
    expect(exam?.dreamStatus).toBe("consolidated");

    const claims = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.sourceId, scope.sourceId));
    expect(claims.every((c) => c.status === "active")).toBe(true);
    const examClaim = claims.find((c) => c.content.includes("exam"));
    expect(examClaim?.forgetAfter?.toISOString()).toBe(
      "2026-12-12T00:00:00.000Z",
    );

    const evidence = await db
      .select()
      .from(schema.evidence)
      .where(
        inArray(
          schema.evidence.claimId,
          claims.map((c) => c.id),
        ),
      );
    const examEvidence = evidence.find((e) => e.excerpt === "exam tomorrow");
    expect(examEvidence?.chunkId).toBe(chunkIds[3]);
    expect(examEvidence?.startOffset).toBe(EXAM.indexOf("exam tomorrow"));

    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("completed");
  });

  test("a failed unit releases its chunks for retry, then fails them on the last attempt", async () => {
    const { ingestionId, chunkIds } = await seedPendingChunks(scope, [
      DECISION,
    ]);
    const failing = {
      jev: fakeJev,
      extract: async (): Promise<CognitiveExtractionResult> => {
        throw new Error("model overloaded");
      },
    };

    await expect(
      runConsolidation(
        { ...scope, mode: "instant" },
        { finalAttempt: false, config: CONFIG, deps: failing },
      ),
    ).rejects.toThrow("model overloaded");
    expect((await chunkRows(chunkIds))[0]?.dreamStatus).toBe("pending");
    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("pending");

    await expect(
      runConsolidation(
        { ...scope, mode: "instant" },
        { finalAttempt: true, config: CONFIG, deps: failing },
      ),
    ).rejects.toThrow();
    expect((await chunkRows(chunkIds))[0]?.dreamStatus).toBe("failed");
    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("failed");
  });

  test("with nothing pending the run is a no-op", async () => {
    const summary = await runConsolidation(
      { ...scope, mode: "dynamic" },
      { finalAttempt: false, config: CONFIG, deps: { jev: fakeJev } },
    );
    expect(summary.claimed).toBe(0);
  });

  test("retrieval excludes expired and non-active claims", async () => {
    const insert = (content: string, extra: Record<string, unknown>) =>
      db
        .insert(schema.memoryClaims)
        .values({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          content,
          kind: "fact",
          status: "active",
          contentHash: claimContentHash(content),
          embedding: Array(768).fill(0.4),
          ...extra,
        })
        .returning({ id: schema.memoryClaims.id });
    const [expired] = await insert("Expired claim.", {
      forgetAfter: sql`now() - interval '1 day'`,
    });
    const [pending] = await insert("Pending claim.", {
      status: "pending_review",
    });
    const [live] = await insert("Live claim.", {
      forgetAfter: sql`now() + interval '1 day'`,
    });

    const candidates = await fetchCandidateClaims({
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      queryText: "claim",
      queryEmbedding: Array(768).fill(0.4),
      retrieval: { ...CONFIG.retrieval, topK: 50 },
    });
    const ids = candidates.map((c) => c.id);
    expect(ids).toContain(live?.id);
    expect(ids).not.toContain(expired?.id);
    expect(ids).not.toContain(pending?.id);
  });
});

describe("bounded scheduling delay", () => {
  test("flushes immediately at threshold or maxWait and waits inactivityDelayMs otherwise", () => {
    const schedule = DEFAULT_DREAMING_CONFIG.schedule;
    const now = new Date("2026-12-11T00:15:00Z");
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 3, approxTokens: 150, oldestPendingAt: now },
          now,
        },
        schedule,
      ),
    ).toBe(180_000);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 15, approxTokens: 500, oldestPendingAt: now },
          now,
        },
        schedule,
      ),
    ).toBe(0);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: {
            count: 2,
            approxTokens: 100,
            oldestPendingAt: new Date("2026-12-11T00:00:00Z"),
          },
          now,
        },
        schedule,
      ),
    ).toBe(0);
  });
});
