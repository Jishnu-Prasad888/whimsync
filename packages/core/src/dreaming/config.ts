import { z } from "zod";

/**
 * One configuration object for the whole Stage 4 dreaming pipeline
 * (filter -> context prep -> prior-claim retrieval -> consolidation).
 *
 * Production resolves it from env (`resolveDreamingConfig(process.env)`);
 * whimsync-evals passes per-run overrides so every strategy can be compared
 * on the same fixtures without touching code.
 */

/** Step 4a: how noisy chunks are dropped before the LLM. */
export const FILTER_STRATEGIES = ["none", "jev", "llm"] as const;
export type FilterStrategy = (typeof FILTER_STRATEGIES)[number];

/** Which neighbouring chunks the filter sees around the scored chunk. */
export const FILTER_WINDOWS = ["curr", "prev_curr", "prev_curr_next"] as const;
export type FilterWindow = (typeof FILTER_WINDOWS)[number];

export const JEV_PROVIDERS = ["cloudflare", "aiml", "typesafe"] as const;
export type JevProvider = (typeof JEV_PROVIDERS)[number];

/** Step 4c: how candidate prior claims are found. */
export const RETRIEVAL_STRATEGIES = [
  "none",
  "vector",
  "bm25",
  "hybrid",
  "hybrid_recent",
] as const;
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number];

/** Step 4d: how kept chunks are grouped into LLM calls. */
export const CONSOLIDATION_GROUPINGS = ["batch", "per_chunk"] as const;
export type ConsolidationGrouping = (typeof CONSOLIDATION_GROUPINGS)[number];

/** Step 4d: system-prompt variant. */
export const PROMPT_VARIANTS = ["default", "strict"] as const;
export type PromptVariant = (typeof PROMPT_VARIANTS)[number];

export const DREAMING_MODES = ["dynamic", "instant"] as const;
export type DreamingMode = (typeof DREAMING_MODES)[number];

export const DreamingConfigSchema = z.object({
  filter: z.object({
    strategy: z.enum(FILTER_STRATEGIES),
    /** Chunks scoring below this are marked `filtered`. */
    threshold: z.number().min(0).max(1),
    window: z.enum(FILTER_WINDOWS),
    /** Chunks scored per filter request. */
    batchSize: z.number().int().min(1).max(64),
    /** Per-request timeout; on timeout/error the batch passes (fail-open). */
    timeoutMs: z.number().int().min(100),
    failOpen: z.boolean(),
    jevProvider: z.enum(JEV_PROVIDERS),
    jevModel: z.string().min(1),
    /** Model for the `llm` filter strategy. */
    llmModel: z.string().min(1),
  }),
  context: z.object({
    /** Prefix each extraction unit with the source title. */
    includeTopic: z.boolean(),
    /** Attach a filtered predecessor as read-only context. */
    attachPrevChunk: z.boolean(),
    /** Upper bound for one extraction unit (approx. tokens, chars / 4). */
    maxGroupTokens: z.number().int().min(100),
  }),
  retrieval: z.object({
    strategy: z.enum(RETRIEVAL_STRATEGIES),
    topK: z.number().int().min(0).max(100),
    /** Most recent same-source claims added by `hybrid_recent`. */
    recentK: z.number().int().min(0).max(50),
    /** Reciprocal-rank-fusion constant. */
    rrfK: z.number().int().min(1),
  }),
  consolidation: z.object({
    model: z.string().min(1),
    temperature: z.number().min(0).max(2),
    maxOutputTokens: z.number().int().min(256),
    grouping: z.enum(CONSOLIDATION_GROUPINGS),
    promptVariant: z.enum(PROMPT_VARIANTS),
  }),
  schedule: z.object({
    /** Flush immediately once pending chunks reach this count. */
    flushChunkThreshold: z.number().int().min(1),
    /** Flush immediately once pending approximate tokens reach this budget. */
    flushTokenThreshold: z.number().int().min(100),
    /** Inactivity wait after the latest chunk while below flush thresholds. */
    inactivityDelayMs: z.number().int().min(0),
    /** Hard ceiling from the oldest pending chunk so slow drips never starve. */
    maxWaitMs: z.number().int().min(0),
  }),
});
export type DreamingConfig = z.infer<typeof DreamingConfigSchema>;

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};
export type DreamingConfigOverrides = DeepPartial<DreamingConfig>;

export const DEFAULT_DREAMING_CONFIG: DreamingConfig = {
  filter: {
    strategy: "jev",
    threshold: 0.35,
    window: "prev_curr_next",
    batchSize: 8,
    timeoutMs: 3000,
    failOpen: true,
    jevProvider: "cloudflare",
    jevModel: "typesafe/jev-1.14.0",
    llmModel: "gemini-3.5-flash-lite",
  },
  context: {
    includeTopic: true,
    attachPrevChunk: true,
    maxGroupTokens: 3000,
  },
  retrieval: {
    strategy: "hybrid_recent",
    topK: 15,
    recentK: 5,
    rrfK: 60,
  },
  consolidation: {
    model: "gemini-3.5-flash-lite",
    temperature: 0,
    maxOutputTokens: 4096,
    grouping: "batch",
    promptVariant: "default",
  },
  schedule: {
    flushChunkThreshold: 15,
    flushTokenThreshold: 3000,
    inactivityDelayMs: 180_000,
    maxWaitMs: 900_000,
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : patch) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return out as T;
}

/** Applies overrides (in order) on top of `base` and validates the result. */
export function mergeDreamingConfig(
  base: DreamingConfig,
  ...overrides: (DreamingConfigOverrides | undefined)[]
): DreamingConfig {
  const merged = overrides.reduce<DreamingConfig>(
    (acc, patch) => deepMerge(acc, patch),
    base,
  );
  return DreamingConfigSchema.parse(merged);
}

const num = (v: string | undefined) =>
  v === undefined || v === "" ? undefined : Number(v);
const bool = (v: string | undefined) =>
  v === undefined || v === "" ? undefined : v === "true" || v === "1";

/**
 * Env overrides (`DREAM_*`). `LLM_MODEL` keeps working as the consolidation
 * model so existing deployments don't change behaviour.
 */
export function dreamingOverridesFromEnv(
  env: Record<string, string | undefined>,
): DreamingConfigOverrides {
  return {
    filter: {
      strategy: env.DREAM_FILTER as FilterStrategy | undefined,
      threshold: num(env.DREAM_FILTER_THRESHOLD),
      window: env.DREAM_FILTER_WINDOW as FilterWindow | undefined,
      batchSize: num(env.DREAM_FILTER_BATCH_SIZE),
      timeoutMs: num(env.DREAM_FILTER_TIMEOUT_MS),
      failOpen: bool(env.DREAM_FILTER_FAIL_OPEN),
      jevProvider: env.JEV_PROVIDER as JevProvider | undefined,
      jevModel: env.JEV_MODEL || undefined,
      llmModel: env.DREAM_FILTER_LLM_MODEL || undefined,
    },
    context: {
      includeTopic: bool(env.DREAM_CONTEXT_TOPIC),
      attachPrevChunk: bool(env.DREAM_CONTEXT_PREV_CHUNK),
      maxGroupTokens: num(env.DREAM_CONTEXT_MAX_GROUP_TOKENS),
    },
    retrieval: {
      strategy: env.DREAM_RETRIEVAL as RetrievalStrategy | undefined,
      topK: num(env.DREAM_RETRIEVAL_TOP_K),
      recentK: num(env.DREAM_RETRIEVAL_RECENT_K),
      rrfK: num(env.DREAM_RETRIEVAL_RRF_K),
    },
    consolidation: {
      model: env.DREAM_CONSOLIDATION_MODEL || env.LLM_MODEL || undefined,
      temperature: num(env.DREAM_CONSOLIDATION_TEMPERATURE),
      maxOutputTokens: num(env.DREAM_CONSOLIDATION_MAX_OUTPUT_TOKENS),
      grouping: env.DREAM_CONSOLIDATION_GROUPING as
        | ConsolidationGrouping
        | undefined,
      promptVariant: env.DREAM_PROMPT_VARIANT as PromptVariant | undefined,
    },
    schedule: {
      flushChunkThreshold: num(env.DREAM_FLUSH_CHUNK_THRESHOLD),
      flushTokenThreshold: num(env.DREAM_FLUSH_TOKEN_THRESHOLD),
      inactivityDelayMs: num(env.DREAM_INACTIVITY_DELAY_MS),
      maxWaitMs: num(env.DREAM_MAX_WAIT_MS),
    },
  };
}

/** Defaults <- env <- explicit overrides. */
export function resolveDreamingConfig(
  env: Record<string, string | undefined> = process.env,
  overrides?: DreamingConfigOverrides,
): DreamingConfig {
  return mergeDreamingConfig(
    DEFAULT_DREAMING_CONFIG,
    dreamingOverridesFromEnv(env),
    overrides,
  );
}

/** Token usage of one model call, for cost accounting. */
export interface ModelUsage {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}
