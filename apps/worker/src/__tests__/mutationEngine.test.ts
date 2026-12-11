import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

mock.module("../services/embeddingService", () => ({
  generateTextEmbedding: async (): Promise<number[]> => Array(768).fill(0.3),
  generateTextEmbeddingsBatch: async (texts: string[]): Promise<number[][]> =>
    texts.map(() => Array(768).fill(0.3)),
}));

import type { ClaimKind, CognitiveExtractionPayload } from "@whimsync/core";
import { and, db, eq, schema } from "@whimsync/db";
import { evaluateAndApplyMutations } from "../mutations/mutationEngine";
import { claimContentHash } from "../services/claimPersistence";
import {
  cleanupWorkerScopes,
  getIngestion,
  type SeededChunk,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;
let otherScope: WorkerTestScope;

async function insertClaim(
  target: WorkerTestScope,
  content: string,
  status: "pending_review" | "active",
  kind: ClaimKind = "fact",
): Promise<string> {
  const [row] = await db
    .insert(schema.memoryClaims)
    .values({
      orgId: target.orgId,
      workspaceId: target.workspaceId,
      sourceId: target.sourceId,
      content,
      kind,
      status,
      contentHash: claimContentHash(content),
      embedding: Array(768).fill(0.1),
    })
    .returning({ id: schema.memoryClaims.id });
  return row.id;
}

function buildPayload(
  job: SeededChunk,
  overrides: Partial<CognitiveExtractionPayload>,
): CognitiveExtractionPayload {
  return {
    chunkIds: [job.chunkId],
    sourceId: job.sourceId,
    orgId: job.orgId,
    workspaceId: job.workspaceId,
    sourceMetadata: {},
    candidateClaims: [],
    extractedClaims: [],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [],
    evidence: [],
    ...overrides,
  };
}

function extracted(id: string, tempId: string, content: string) {
  return {
    id,
    tempId,
    content,
    kind: "fact" as const,
    confidence: 0.9,
    categories: [],
    contentHash: claimContentHash(content),
    occurredAt: null,
    forgetAfter: null,
    embedding: Array(768).fill(0.1),
  };
}

describe("Mutation Evaluation & Atomic Status Transition (`evaluateAndApplyMutations`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
    otherScope = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope, otherScope]);
  });

  test("flips `pending_review` to `active`, links evidence, and marks the chunk consolidated", async () => {
    const content = "User loves Postgres and pgvector.";
    const job = await seedChunk(scope, content);
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
        evidence: [
          {
            claimTempId: "claim_1",
            chunkId: job.chunkId,
            startOffset: 0,
            endOffset: content.length,
            excerpt: content,
          },
        ],
      }),
    );

    const [claim] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, pendingId));
    expect(claim.status).toBe("active");

    const evidenceRows = await db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.claimId, pendingId));
    expect(evidenceRows.length).toBe(1);
    expect(evidenceRows[0].chunkId).toBe(job.chunkId);

    const [chunk] = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, job.chunkId));
    expect(chunk.dreamStatus).toBe("consolidated");
  });

  test("applies `update` mutations: supersedes the candidate and links replacement claim with an UPDATES edge", async () => {
    const job = await seedChunk(
      scope,
      "User no longer lives in New York, moved to Seattle.",
    );
    const oldClaimId = await insertClaim(
      scope,
      "User lives in New York.",
      "active",
    );
    const replacementId = await insertClaim(
      scope,
      "User lives in Seattle.",
      "pending_review",
    );

    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          {
            id: oldClaimId,
            content: "User lives in New York.",
            kind: "fact",
            recordedAt: new Date(),
          },
        ],
        extractedClaims: [
          extracted(replacementId, "claim_replace", "User lives in Seattle."),
        ],
        mutations: [
          {
            targetClaimId: oldClaimId,
            action: "update",
            replacementTempId: "claim_replace",
            reason: "User moved from New York to Seattle.",
          },
        ],
      }),
    );

    const [superseded] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, oldClaimId));
    expect(superseded.status).toBe("superseded");

    const [replacement] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, replacementId));
    expect(replacement.status).toBe("active");

    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(
        and(
          eq(schema.memoryRelationships.sourceClaimId, replacementId),
          eq(schema.memoryRelationships.targetClaimId, oldClaimId),
          eq(schema.memoryRelationships.relation, "UPDATES"),
        ),
      );
    expect(edges.length).toBe(1);
  });

  test("links UPDATES edge to surviving active claim when replacement deduplicates by contentHash", async () => {
    const dupContent = "User works on Whimsync.";
    const job = await seedChunk(scope, "Still working on Whimsync, not Acme.");
    const oldClaimId = await insertClaim(
      scope,
      "User works at Acme.",
      "active",
    );
    const existingActiveId = await insertClaim(scope, dupContent, "active");
    const pendingDupId = await insertClaim(scope, dupContent, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          {
            id: oldClaimId,
            content: "User works at Acme.",
            kind: "fact",
            recordedAt: new Date(),
          },
        ],
        extractedClaims: [extracted(pendingDupId, "claim_dup_upd", dupContent)],
        mutations: [
          {
            targetClaimId: oldClaimId,
            action: "update",
            replacementTempId: "claim_dup_upd",
            reason: "Changed company.",
          },
        ],
      }),
    );

    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(
        and(
          eq(schema.memoryRelationships.sourceClaimId, existingActiveId),
          eq(schema.memoryRelationships.targetClaimId, oldClaimId),
          eq(schema.memoryRelationships.relation, "UPDATES"),
        ),
      );
    expect(edges.length).toBe(1);
  });

  test("deduplicates against an active claim with the same `contentHash` in the same source", async () => {
    const content = "User uses Bun.";
    const job = await seedChunk(scope, content);
    const existingId = await insertClaim(scope, content, "active");
    const duplicateId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(duplicateId, "claim_dup", content)],
        evidence: [
          {
            claimTempId: "claim_dup",
            chunkId: job.chunkId,
            startOffset: 0,
            endOffset: content.length,
            excerpt: content,
          },
        ],
      }),
    );

    const purged = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, duplicateId));
    expect(purged.length).toBe(0);

    const evidenceRows = await db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.claimId, existingId));
    expect(evidenceRows.length).toBe(1);
  });

  test("does not deduplicate against claims owned by a different source", async () => {
    const content = "User drinks oat milk.";
    const [otherSource] = await db
      .insert(schema.sources)
      .values({ orgId: scope.orgId, workspaceId: scope.workspaceId })
      .returning();
    await insertClaim(
      { ...scope, sourceId: otherSource.id },
      content,
      "active",
    );

    const job = await seedChunk(scope, content);
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
      }),
    );

    const [claim] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, pendingId));
    expect(claim.status).toBe("active");
  });

  test("skips duplicate active edges instead of aborting the transaction", async () => {
    const job = await seedChunk(scope, "Bun extends JavaScript tooling.");
    const a = await insertClaim(scope, "Bun is a runtime.", "active");
    const b = await insertClaim(scope, "Bun bundles code.", "active");
    const edge = {
      sourceTempId: a,
      targetIdOrTempId: b,
      relation: "EXTENDS" as const,
      reason: "Same tool.",
    };

    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          { id: a, content: "", kind: "fact", recordedAt: new Date() },
          { id: b, content: "", kind: "fact", recordedAt: new Date() },
        ],
        memoryRelationships: [edge, edge],
      }),
    );

    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(eq(schema.memoryRelationships.sourceClaimId, a));
    expect(edges.length).toBe(1);

    const [chunk] = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, job.chunkId));
    expect(chunk.dreamStatus).toBe("consolidated");
  });

  test("upserts entities case-insensitively and stores quintuplet context and reason", async () => {
    const content = "PostgreSQL powers the memory store.";
    const job = await seedChunk(scope, content);
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
        entityRelationships: [
          {
            subject: "PostgreSQL",
            predicate: "powers",
            object: "memory store",
            context: "engineering",
            reason: "Stated directly.",
            sourceTempId: "claim_1",
          },
          {
            subject: "postgresql ",
            predicate: "uses",
            object: "pgvector",
            context: "engineering",
            reason: "Implied.",
            sourceTempId: "claim_1",
          },
        ],
      }),
    );

    const entities = await db
      .select()
      .from(schema.entities)
      .where(
        and(
          eq(schema.entities.workspaceId, scope.workspaceId),
          eq(schema.entities.normalizedName, "postgresql"),
        ),
      );
    expect(entities.length).toBe(1);
    expect(entities[0].canonicalName).toBe("PostgreSQL");

    const quintuplets = await db
      .select()
      .from(schema.entityRelationships)
      .where(eq(schema.entityRelationships.subjectEntityId, entities[0].id));
    expect(quintuplets.length).toBe(2);
    expect(quintuplets[0].context).toBe("engineering");
    expect(quintuplets.every((q) => q.reason)).toBe(true);
  });

  test("rejects claim edges that span workspaces at the database level", async () => {
    const mine = await insertClaim(scope, "Workspace A fact.", "active");
    const theirs = await insertClaim(otherScope, "Workspace B fact.", "active");

    let rejection: unknown;
    try {
      await db.insert(schema.memoryRelationships).values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceClaimId: mine,
        targetClaimId: theirs,
        relation: "SUPPORTS",
      });
    } catch (err) {
      rejection = err;
    }
    expect(rejection).toBeInstanceOf(Error);
  });

  test("deleting a source cascades to its ingestions, chunks and claims", async () => {
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId: scope.orgId, workspaceId: scope.workspaceId })
      .returning();
    const sourceScope = { ...scope, sourceId: source.id };
    const job = await seedChunk(sourceScope, "Ephemeral note.");
    const claimId = await insertClaim(sourceScope, "Ephemeral note.", "active");

    await db.delete(schema.sources).where(eq(schema.sources.id, source.id));

    expect(await getIngestion(job.ingestionId)).toBeUndefined();
    const chunks = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, job.chunkId));
    expect(chunks.length).toBe(0);
    const claims = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, claimId));
    expect(claims.length).toBe(0);
  });
});
