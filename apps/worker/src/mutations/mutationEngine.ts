import crypto from "node:crypto";
import type { CognitiveExtractionPayload } from "@whimsync/core";
import { and, db, eq, schema, sql } from "@whimsync/db";
import { claimContentHash } from "../services/claimPersistence";
import { markChunksConsolidated } from "../services/dreamProgress";
import { generateTextEmbedding } from "../services/embeddingService";

/**
 * Mutation Evaluation & Atomic Status Transition
 *
 * Executes a single atomic database transaction applying proposed mutations against candidate claims,
 * deduplicating new claims against the source's active claims by `contentHash`, atomically flipping
 * `pending_review` claims to `active` (and superseded claims to `superseded`), linking
 * `evidence`, `memory_relationships`, and `entity_relationships`, and marking the unit's
 * chunks `consolidated`.
 */
export async function evaluateAndApplyMutations(
  payload: CognitiveExtractionPayload,
): Promise<void> {
  const scope = { orgId: payload.orgId, workspaceId: payload.workspaceId };

  // Map linking `tempId` proposed by LLM to the actual Postgres UUID (`memory_claims.id`)
  const tempIdToUUID = new Map<string, string>();
  for (const claim of payload.extractedClaims) {
    tempIdToUUID.set(claim.tempId, claim.id);
  }

  // Also pre-seed known candidate claims so edges between old and new resolve cleanly
  for (const candidate of payload.candidateClaims) {
    tempIdToUUID.set(candidate.id, candidate.id);
  }

  // Embed replacement texts before opening the transaction (no network I/O inside it)
  const replacementEmbeddings = new Map<string, number[]>();
  for (const mutation of payload.mutations) {
    const text = mutation.replacementContent?.trim();
    if (mutation.action !== "update" || !text) continue;
    const hash = claimContentHash(text);
    const alreadyExtracted = payload.extractedClaims.some(
      (c) => c.contentHash === hash,
    );
    if (!alreadyExtracted && !replacementEmbeddings.has(hash)) {
      replacementEmbeddings.set(hash, await generateTextEmbedding(text));
    }
  }

  await db.transaction(async (tx) => {
    // 1. Evaluate & apply mutations against active candidate claims of this workspace
    for (const mutation of payload.mutations) {
      if (mutation.action === "noop") {
        continue;
      }

      // Flip 'active' -> 'superseded' to preserve the historical audit trail
      const [superseded] = await tx
        .update(schema.memoryClaims)
        .set({ status: "superseded", updatedAt: new Date() })
        .where(
          and(
            eq(schema.memoryClaims.id, mutation.targetClaimId),
            eq(schema.memoryClaims.workspaceId, payload.workspaceId),
            eq(schema.memoryClaims.status, "active"),
          ),
        )
        .returning({ id: schema.memoryClaims.id });

      const replacementText = mutation.replacementContent?.trim();
      if (mutation.action !== "update" || !superseded || !replacementText) {
        continue;
      }

      const replacementHash = claimContentHash(replacementText);
      let replacementClaimUUID = payload.extractedClaims.find(
        (c) => c.contentHash === replacementHash,
      )?.id;

      if (!replacementClaimUUID) {
        // Insert the replacement as an active claim of the current source
        replacementClaimUUID = crypto.randomUUID();
        await tx.insert(schema.memoryClaims).values({
          id: replacementClaimUUID,
          ...scope,
          sourceId: payload.sourceId,
          content: replacementText,
          kind: "fact",
          status: "active",
          confidence: 1.0,
          categories: [],
          contentHash: replacementHash,
          metadata: {
            ...payload.sourceMetadata,
            updateReason: mutation.reason,
          },
          embedding: replacementEmbeddings.get(replacementHash),
        });
      }

      // Link UPDATES relationship (`replacementClaim -> targetClaim`)
      await tx
        .insert(schema.memoryRelationships)
        .values({
          ...scope,
          sourceClaimId: replacementClaimUUID,
          targetClaimId: mutation.targetClaimId,
          relation: "UPDATES",
          confidence: 1.0,
          reason: mutation.reason,
          validAt: new Date(),
        })
        .onConflictDoNothing();
    }

    // 2. Deduplicate against the source's active claims and flip the rest to `active`
    for (const extracted of payload.extractedClaims) {
      const [existingActive] = await tx
        .select({ id: schema.memoryClaims.id })
        .from(schema.memoryClaims)
        .where(
          and(
            eq(schema.memoryClaims.sourceId, payload.sourceId),
            eq(schema.memoryClaims.contentHash, extracted.contentHash),
            eq(schema.memoryClaims.status, "active"),
          ),
        )
        .limit(1);

      if (existingActive) {
        // Redirect tempId map to existing active claim and purge the duplicate
        tempIdToUUID.set(extracted.tempId, existingActive.id);
        await tx
          .delete(schema.memoryClaims)
          .where(eq(schema.memoryClaims.id, extracted.id));
      } else {
        await tx
          .update(schema.memoryClaims)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(schema.memoryClaims.id, extracted.id));
      }
    }

    // 3. Evidence citations linking active claims to the chunk holding each excerpt
    const evidenceToInsert = [];
    for (const ev of payload.evidence) {
      const targetUUID = tempIdToUUID.get(ev.claimTempId);
      if (targetUUID) {
        evidenceToInsert.push({
          claimId: targetUUID,
          chunkId: ev.chunkId,
          startOffset: ev.startOffset,
          endOffset: ev.endOffset,
          excerpt: ev.excerpt,
          confidence: 1.0,
        });
      }
    }
    if (evidenceToInsert.length > 0) {
      await tx.insert(schema.evidence).values(evidenceToInsert);
    }

    // 4. memory_relationships edges between claims (duplicates of active edges are skipped)
    const relsToInsert = [];
    for (const rel of payload.memoryRelationships) {
      const sourceUUID = tempIdToUUID.get(rel.sourceTempId);
      const targetUUID =
        tempIdToUUID.get(rel.targetIdOrTempId) ?? rel.targetIdOrTempId;

      if (sourceUUID && targetUUID && sourceUUID !== targetUUID) {
        relsToInsert.push({
          ...scope,
          sourceClaimId: sourceUUID,
          targetClaimId: targetUUID,
          relation: rel.relation,
          confidence: 1.0,
          reason: rel.reason,
          validAt: new Date(),
        });
      }
    }
    if (relsToInsert.length > 0) {
      await tx
        .insert(schema.memoryRelationships)
        .values(relsToInsert)
        .onConflictDoNothing();
    }

    // 5. Upsert subject entities and insert quintuplets
    for (const er of payload.entityRelationships) {
      const sourceUUID = tempIdToUUID.get(er.sourceTempId);
      if (!sourceUUID) {
        continue;
      }

      const [subject] = await tx
        .insert(schema.entities)
        .values({
          ...scope,
          canonicalName: er.subject.trim(),
          normalizedName: schema.normalizeEntityName(er.subject),
        })
        .onConflictDoUpdate({
          target: [schema.entities.workspaceId, schema.entities.normalizedName],
          set: { lastSeenAt: sql`now()`, updatedAt: sql`now()` },
        })
        .returning({ id: schema.entities.id });

      await tx.insert(schema.entityRelationships).values({
        ...scope,
        subjectEntityId: subject.id,
        predicate: er.predicate,
        objectEntityId: null,
        objectLiteral: er.object,
        context: er.context,
        reason: er.reason,
        sourceClaimId: sourceUUID,
        confidence: 1.0,
        validAt: new Date(),
      });
    }

    // 6. Mark the unit's chunks consolidated
    await markChunksConsolidated(tx, payload.chunkIds);
  });

  console.log(
    `[MutationEngine] Committed atomic transaction for ${payload.chunkIds.length} chunk(s) of source ${payload.sourceId}.`,
  );
}
