import type { DreamingConfig } from "@whimsync/core";
import type { DreamChunk, FilterDecision } from "./noiseGate";

/**
 * Step 4b: turn kept chunks into extraction units (one LLM call each).
 *
 * - grouping "batch": contiguous kept chunks are grouped up to
 *   `maxGroupTokens`; a filtered chunk ends a group.
 * - grouping "per_chunk": one unit per kept chunk.
 * When the chunk right before a unit was filtered and `attachPrevChunk` is
 * on, it is attached as read-only context (never a claim source).
 */

export interface ExtractionUnit {
  topic: string | null;
  chunks: DreamChunk[];
  prevContext: DreamChunk | null;
}

/** Rough token estimate (chars / 4), enough for grouping budgets. */
export const approxTokens = (text: string) => Math.ceil(text.length / 4);

export function buildExtractionUnits(
  input: {
    topic: string | null;
    chunks: DreamChunk[];
    decisions: FilterDecision[];
  },
  context: DreamingConfig["context"],
  grouping: DreamingConfig["consolidation"]["grouping"],
): ExtractionUnit[] {
  const kept = new Map(input.decisions.map((d) => [d.chunkId, d.kept]));
  const sorted = [...input.chunks].sort((a, b) => a.index - b.index);
  const topic = context.includeTopic ? input.topic : null;
  const units: ExtractionUnit[] = [];

  let current: DreamChunk[] = [];
  let tokens = 0;
  let prevContext: DreamChunk | null = null;

  const flush = () => {
    if (current.length) units.push({ topic, chunks: current, prevContext });
    current = [];
    tokens = 0;
    prevContext = null;
  };

  sorted.forEach((chunk, i) => {
    if (kept.get(chunk.id) === false) {
      flush();
      return;
    }
    const size = approxTokens(chunk.text);
    const overBudget =
      current.length > 0 && tokens + size > context.maxGroupTokens;
    if (grouping === "per_chunk" || overBudget) flush();
    if (!current.length) {
      const before = sorted[i - 1];
      prevContext =
        context.attachPrevChunk && before && kept.get(before.id) === false
          ? before
          : null;
    }
    current.push(chunk);
    tokens += size;
  });
  flush();
  return units;
}

/** The text sent as the episode (chunks tagged so evidence can be traced). */
export function unitText(unit: ExtractionUnit): string {
  return unit.chunks.length === 1
    ? (unit.chunks[0] as DreamChunk).text
    : unit.chunks.map((c) => `[chunk ${c.index}]\n${c.text}`).join("\n\n");
}
