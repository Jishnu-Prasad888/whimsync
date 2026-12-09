import type {
  CandidateClaim,
  CognitiveExtractionResult,
  DreamingConfig,
  ModelUsage,
} from "@whimsync/core";
import {
  type ExtractionOptions,
  executeStructuredExtraction,
} from "../services/llmService";
import {
  buildExtractionUnits,
  type ExtractionUnit,
  unitText,
} from "./contextPrep";
import {
  type DreamChunk,
  type FilterResult,
  filterChunks,
  type NoiseGateDeps,
} from "./noiseGate";

/**
 * Stage 4 orchestration: filter (4a) -> context prep (4b) -> prior-claim
 * retrieval (4c) -> one structured LLM call per extraction unit (4d).
 *
 * Pure apart from the injected `retrieve` and model calls: the consolidation
 * consumer passes a Postgres retriever, whimsync-evals an in-memory one.
 * Persistence (pending_review + atomic mutation commit) happens after this.
 */

export interface ResolvedEvidence {
  claimTempId: string;
  excerpt: string;
  /** Chunk containing the excerpt, or null when it is not verbatim in any unit chunk. */
  chunkId: string | null;
  startOffset: number | null;
  endOffset: number | null;
}

export interface UnitOutcome {
  unit: ExtractionUnit;
  candidates: CandidateClaim[];
  result: CognitiveExtractionResult | null;
  evidence: ResolvedEvidence[];
  usage: ModelUsage | null;
  latencyMs: number;
  error?: string;
}

export interface DreamOutcome {
  filter: FilterResult;
  units: UnitOutcome[];
  latencyMs: number;
}

export type CandidateRetriever = (
  unit: ExtractionUnit,
  queryText: string,
) => Promise<CandidateClaim[]>;

export type Extract = (
  text: string,
  candidates: CandidateClaim[],
  options: ExtractionOptions,
) => Promise<CognitiveExtractionResult>;

export interface DreamDeps extends NoiseGateDeps {
  retrieve: CandidateRetriever;
  extract?: Extract;
  now?: Date;
  /**
   * Units run concurrently up to this limit (default 1: sequential, so a
   * unit's candidates can include claims committed by an earlier unit when
   * the retriever reads live state).
   */
  concurrency?: number;
}

/** Locates each evidence excerpt verbatim in the unit's chunks. */
export function resolveEvidence(
  evidence: CognitiveExtractionResult["evidence"],
  chunks: DreamChunk[],
): ResolvedEvidence[] {
  return evidence.map((ev) => {
    for (const chunk of chunks) {
      const start = ev.excerpt ? chunk.text.indexOf(ev.excerpt) : -1;
      if (start !== -1) {
        return {
          ...ev,
          chunkId: chunk.id,
          startOffset: start,
          endOffset: start + ev.excerpt.length,
        };
      }
    }
    return { ...ev, chunkId: null, startOffset: null, endOffset: null };
  });
}

export async function consolidateUnit(
  unit: ExtractionUnit,
  config: DreamingConfig,
  deps: DreamDeps,
): Promise<UnitOutcome> {
  const start = performance.now();
  const text = unitText(unit);
  let candidates: CandidateClaim[] = [];
  let usage: ModelUsage | null = null;
  try {
    candidates =
      config.retrieval.strategy === "none" || config.retrieval.topK === 0
        ? []
        : await deps.retrieve(unit, text);
    const extract = deps.extract ?? executeStructuredExtraction;
    const result = await extract(text, candidates, {
      model: config.consolidation.model,
      temperature: config.consolidation.temperature,
      maxOutputTokens: config.consolidation.maxOutputTokens,
      promptVariant: config.consolidation.promptVariant,
      topic: unit.topic,
      prevContext: unit.prevContext?.text ?? null,
      now: deps.now ?? new Date(),
      onUsage: (u) => {
        usage = u;
      },
    });
    return {
      unit,
      candidates,
      result,
      evidence: resolveEvidence(result.evidence, unit.chunks),
      usage,
      latencyMs: performance.now() - start,
    };
  } catch (err) {
    return {
      unit,
      candidates,
      result: null,
      evidence: [],
      usage,
      latencyMs: performance.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runDreamPipeline(
  input: { topic: string | null; chunks: DreamChunk[] },
  config: DreamingConfig,
  deps: DreamDeps,
): Promise<DreamOutcome> {
  const start = performance.now();
  const filter = await filterChunks(input, config.filter, deps);
  const units = buildExtractionUnits(
    { ...input, decisions: filter.decisions },
    config.context,
    config.consolidation.grouping,
  );

  const outcomes: UnitOutcome[] = new Array(units.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, deps.concurrency ?? 1), units.length) },
    async () => {
      while (next < units.length) {
        const i = next++;
        outcomes[i] = await consolidateUnit(
          units[i] as ExtractionUnit,
          config,
          deps,
        );
      }
    },
  );
  await Promise.all(workers);

  return { filter, units: outcomes, latencyMs: performance.now() - start };
}
