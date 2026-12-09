import {
  type CognitiveExtractionPayload,
  type ConsolidationJobData,
  type DreamingConfig,
  resolveDreamingConfig,
} from "@whimsync/core";
import { db, eq, schema } from "@whimsync/db";
import { evaluateAndApplyMutations } from "../mutations/mutationEngine";
import {
  fetchCandidateClaims,
  persistPendingClaims,
} from "../services/claimPersistence";
import {
  type ClaimedChunk,
  claimPendingChunks,
  recordFilterDecisions,
  releaseQueuedChunks,
  settleDreaming,
} from "../services/dreamProgress";
import { generateTextEmbedding } from "../services/embeddingService";
import {
  type DreamDeps,
  type DreamOutcome,
  runDreamPipeline,
  type UnitOutcome,
} from "./consolidator";
import type { DreamChunk } from "./noiseGate";
import { retrievalSignals } from "./retrieval";

/**
 * One consolidation run for a source (Stage 4, DB side):
 * claim pending chunks -> runDreamPipeline (filter, context, Postgres
 * retrieval, single-call extraction) -> per unit: pending_review buffer +
 * atomic mutation commit -> settle each ingestion's dreaming_status.
 *
 * Chunks of a unit that failed are released (pending on retry, failed on the
 * final attempt) and the run throws so BullMQ retries only those.
 */

export interface DreamRunSummary {
  claimed: number;
  filtered: number;
  units: number;
  committedUnits: number;
  failedUnits: number;
  outcome: DreamOutcome | null;
}

export class DreamRunError extends Error {}

/** Postgres retriever for runDreamPipeline. */
export function postgresRetriever(
  data: Pick<ConsolidationJobData, "workspaceId" | "sourceId">,
  retrieval: DreamingConfig["retrieval"],
): DreamDeps["retrieve"] {
  const signals = retrievalSignals(retrieval.strategy);
  return async (_unit, queryText) =>
    fetchCandidateClaims({
      workspaceId: data.workspaceId,
      sourceId: data.sourceId,
      queryText,
      queryEmbedding: signals.vector
        ? await generateTextEmbedding(queryText)
        : undefined,
      retrieval,
    });
}

async function commitUnit(
  data: ConsolidationJobData,
  sourceMetadata: Record<string, unknown>,
  outcome: UnitOutcome,
): Promise<void> {
  const result = outcome.result;
  if (!result) throw new DreamRunError(outcome.error ?? "unit failed");
  const extractedClaims = await persistPendingClaims({
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    sourceMetadata,
    claims: result.claims,
  });
  const fallbackChunk = outcome.unit.chunks[0]?.id as string;
  const payload: CognitiveExtractionPayload = {
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    chunkIds: outcome.unit.chunks.map((c) => c.id),
    sourceMetadata,
    candidateClaims: outcome.candidates,
    extractedClaims,
    memoryRelationships: result.memoryRelationships,
    entityRelationships: result.entityRelationships,
    mutations: result.mutations,
    // Excerpts not found verbatim cite the unit's first chunk without offsets
    evidence: outcome.evidence.map((ev) => ({
      claimTempId: ev.claimTempId,
      excerpt: ev.excerpt,
      chunkId: ev.chunkId ?? fallbackChunk,
      startOffset: ev.startOffset,
      endOffset: ev.endOffset,
    })),
  };
  await evaluateAndApplyMutations(payload);
}

export async function runConsolidation(
  data: ConsolidationJobData,
  options: {
    finalAttempt: boolean;
    config?: DreamingConfig;
    deps?: Partial<DreamDeps>;
  },
): Promise<DreamRunSummary> {
  const config = options.config ?? resolveDreamingConfig(process.env);
  const [source] = await db
    .select({ title: schema.sources.title, metadata: schema.sources.metadata })
    .from(schema.sources)
    .where(eq(schema.sources.id, data.sourceId))
    .limit(1);
  if (!source) {
    // Source deleted after scheduling: nothing left to consolidate
    return {
      claimed: 0,
      filtered: 0,
      units: 0,
      committedUnits: 0,
      failedUnits: 0,
      outcome: null,
    };
  }

  const claimed = await claimPendingChunks(data.workspaceId, data.sourceId);
  const ingestionIds = [...new Set(claimed.map((c) => c.ingestionId))];
  const summary: DreamRunSummary = {
    claimed: claimed.length,
    filtered: 0,
    units: 0,
    committedUnits: 0,
    failedUnits: 0,
    outcome: null,
  };
  if (claimed.length === 0) return summary;

  // Source order across ingestions -> one global index for the pipeline
  const chunks: DreamChunk[] = claimed.map((c: ClaimedChunk, index) => ({
    id: c.id,
    index,
    text: c.rawText,
  }));
  const failedChunkIds: string[] = [];
  let firstError: string | undefined;

  try {
    const outcome = await runDreamPipeline(
      { topic: source.title, chunks },
      config,
      {
        retrieve: postgresRetriever(data, config.retrieval),
        ...options.deps,
      },
    );
    summary.outcome = outcome;
    summary.units = outcome.units.length;
    summary.filtered = outcome.filter.decisions.filter((d) => !d.kept).length;
    await recordFilterDecisions(outcome.filter.decisions);

    // Sequential commits keep supersede/dedup decisions ordered within the source
    for (const unit of outcome.units) {
      try {
        await commitUnit(data, source.metadata, unit);
        summary.committedUnits++;
      } catch (err) {
        summary.failedUnits++;
        firstError ??= err instanceof Error ? err.message : String(err);
        failedChunkIds.push(...unit.unit.chunks.map((c) => c.id));
      }
    }
  } catch (err) {
    // The filter itself failed (fail-open disabled): release everything
    firstError = err instanceof Error ? err.message : String(err);
    failedChunkIds.push(...chunks.map((c) => c.id));
  }

  if (failedChunkIds.length) {
    await releaseQueuedChunks(
      failedChunkIds,
      options.finalAttempt ? "failed" : "pending",
    );
  }
  await settleDreaming(db, ingestionIds);

  if (firstError) {
    throw new DreamRunError(
      `${summary.failedUnits || "all"} unit(s) failed for source ${data.sourceId}: ${firstError}`,
    );
  }
  return summary;
}
