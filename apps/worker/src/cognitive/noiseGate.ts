import type { DreamingConfig, FilterWindow, ModelUsage } from "@whimsync/core";
import { getAiClient } from "../services/aiClient";
import { createJevClient, type JevCaller } from "../services/jevClient";

/**
 * Step 4a: drop noisy chunks before the consolidation LLM.
 *
 * Strategies (`config.filter.strategy`):
 * - none: every chunk passes, no model call.
 * - jev:  one Jev request per batch; shared `state` (topic + batch chunks +
 *         one read-only anchor on each side) and one `noul` question per chunk.
 * - llm:  one structured Gemini call per batch returning a 0..1 score per chunk.
 *
 * A failed or timed-out batch passes all its chunks (`score = null`) when
 * `failOpen` is set, so ingestion never stalls on the filter.
 */

export interface DreamChunk {
  id: string;
  /** Position within the source; chunks are scored in this order. */
  index: number;
  text: string;
}

export interface FilterDecision {
  chunkId: string;
  score: number | null;
  kept: boolean;
}

export interface FilterResult {
  decisions: FilterDecision[];
  usage: ModelUsage[];
  errors: string[];
  latencyMs: number;
}

export type LlmScorer = (args: {
  model: string;
  prompt: string;
  keys: string[];
  timeoutMs: number;
}) => Promise<{
  scores: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
}>;

export interface NoiseGateDeps {
  jev?: JevCaller;
  llm?: LlmScorer;
}

const KEEP_RULE =
  "durable information worth remembering about the user, project or topic (facts, preferences, decisions, goals, plans, or a question/setup whose answer or decision is in a neighbouring chunk)";
const DROP_RULE =
  "greetings, sign-offs, mic checks, filler, acknowledgements or small talk with nothing to remember";

function neighbours(window: FilterWindow) {
  return {
    prev: window !== "curr",
    next: window === "prev_curr_next",
  };
}

function questionFor(key: string, window: FilterWindow): string {
  const { prev, next } = neighbours(window);
  const scope = [
    prev ? "the chunk before it" : null,
    next ? "the chunk after it" : null,
  ].filter(Boolean);
  const read = scope.length
    ? ` Read it together with ${scope.join(" and ")} for context, but judge only ${key}.`
    : ` Judge ${key} on its own.`;
  return `Does chunk ${key} contain ${KEEP_RULE}, rather than ${DROP_RULE}?${read}`;
}

/** Splits chunks into batches with read-only anchors per the window. */
export function planBatches(
  chunks: DreamChunk[],
  batchSize: number,
  window: FilterWindow,
) {
  const sorted = [...chunks].sort((a, b) => a.index - b.index);
  const { prev, next } = neighbours(window);
  const batches: {
    scored: DreamChunk[];
    before?: DreamChunk;
    after?: DreamChunk;
  }[] = [];
  for (let i = 0; i < sorted.length; i += batchSize) {
    const scored = sorted.slice(i, i + batchSize);
    batches.push({
      scored,
      before: prev && i > 0 ? sorted[i - 1] : undefined,
      after: next ? sorted[i + batchSize] : undefined,
    });
  }
  return batches;
}

const keyOf = (c: DreamChunk) => `c${c.index}`;

function stateFor(
  topic: string | null,
  batch: ReturnType<typeof planBatches>[number],
) {
  return {
    topic: topic ?? "(untitled)",
    chunks: [
      ...(batch.before
        ? [
            {
              key: keyOf(batch.before),
              role: "context_only",
              text: batch.before.text,
            },
          ]
        : []),
      ...batch.scored.map((c) => ({
        key: keyOf(c),
        role: "score",
        text: c.text,
      })),
      ...(batch.after
        ? [
            {
              key: keyOf(batch.after),
              role: "context_only",
              text: batch.after.text,
            },
          ]
        : []),
    ],
  };
}

function llmPrompt(
  topic: string | null,
  batch: ReturnType<typeof planBatches>[number],
  window: FilterWindow,
) {
  const state = stateFor(topic, batch);
  return `You filter conversation/document chunks before memory extraction.
For each chunk with role "score", return the probability (0..1) that it contains ${KEEP_RULE}, rather than ${DROP_RULE}.
${window === "curr" ? "Judge every chunk on its own." : `Use neighbouring chunks (${window}) only as context.`}
Chunks with role "context_only" are not scored.

${JSON.stringify(state, null, 2)}`;
}

/** Default LLM scorer: Gemini structured output `{ scores: [{ key, score }] }`. */
export const geminiScorer: LlmScorer = async ({
  model,
  prompt,
  keys,
  timeoutMs,
}) => {
  const response = await getAiClient().models.generateContent({
    model,
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "object",
        properties: {
          scores: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string", enum: keys },
                score: { type: "number", minimum: 0, maximum: 1 },
              },
              required: ["key", "score"],
            },
          },
        },
        required: ["scores"],
      },
      temperature: 0,
      abortSignal: AbortSignal.timeout(timeoutMs),
    },
  });
  if (!response.text) throw new Error("Empty filter response from Gemini.");
  const parsed = JSON.parse(response.text) as {
    scores: { key: string; score: number }[];
  };
  return {
    scores: Object.fromEntries(parsed.scores.map((s) => [s.key, s.score])),
    inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
  };
};

function addUsage(
  usage: ModelUsage[],
  model: string,
  input: number,
  output: number,
) {
  const row = usage.find((u) => u.model === model);
  if (row) {
    row.calls++;
    row.inputTokens += input;
    row.outputTokens += output;
  } else {
    usage.push({ model, calls: 1, inputTokens: input, outputTokens: output });
  }
}

export async function filterChunks(
  input: { topic: string | null; chunks: DreamChunk[] },
  config: DreamingConfig["filter"],
  deps: NoiseGateDeps = {},
): Promise<FilterResult> {
  const start = performance.now();
  const usage: ModelUsage[] = [];
  const errors: string[] = [];

  if (config.strategy === "none" || input.chunks.length === 0) {
    return {
      decisions: input.chunks.map((c) => ({
        chunkId: c.id,
        score: null,
        kept: true,
      })),
      usage,
      errors,
      latencyMs: performance.now() - start,
    };
  }

  const batches = planBatches(input.chunks, config.batchSize, config.window);
  const results = await Promise.all(
    batches.map(async (batch) => {
      const keys = batch.scored.map(keyOf);
      try {
        let scores: Record<string, number>;
        if (config.strategy === "jev") {
          const jev = deps.jev ?? createJevClient();
          const res = await jev({
            provider: config.jevProvider,
            model: config.jevModel,
            state: stateFor(input.topic, batch),
            questions: Object.fromEntries(
              keys.map((k) => [
                k,
                {
                  type: "noul" as const,
                  instructions: questionFor(k, config.window),
                },
              ]),
            ),
            timeoutMs: config.timeoutMs,
          });
          addUsage(usage, res.model, res.inputTokens, res.outputTokens);
          scores = res.answers;
        } else {
          const llm = deps.llm ?? geminiScorer;
          const res = await llm({
            model: config.llmModel,
            prompt: llmPrompt(input.topic, batch, config.window),
            keys,
            timeoutMs: config.timeoutMs,
          });
          addUsage(usage, config.llmModel, res.inputTokens, res.outputTokens);
          scores = res.scores;
        }
        return batch.scored.map((c) => {
          const score = scores[keyOf(c)];
          // A chunk the model skipped is treated like a failed score.
          if (typeof score !== "number") {
            return { chunkId: c.id, score: null, kept: config.failOpen };
          }
          return { chunkId: c.id, score, kept: score >= config.threshold };
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!config.failOpen) throw err;
        errors.push(message);
        return batch.scored.map((c) => ({
          chunkId: c.id,
          score: null,
          kept: true,
        }));
      }
    }),
  );

  return {
    decisions: results.flat(),
    usage,
    errors,
    latencyMs: performance.now() - start,
  };
}
