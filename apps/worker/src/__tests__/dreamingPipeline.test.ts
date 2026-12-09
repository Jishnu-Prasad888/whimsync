import { describe, expect, test } from "bun:test";
import {
  type CognitiveExtractionResult,
  DEFAULT_DREAMING_CONFIG,
  mergeDreamingConfig,
  resolveDreamingConfig,
} from "@whimsync/core";
import { resolveEvidence, runDreamPipeline } from "../cognitive/consolidator";
import { buildExtractionUnits, unitText } from "../cognitive/contextPrep";
import {
  type DreamChunk,
  filterChunks,
  planBatches,
} from "../cognitive/noiseGate";
import { bm25Rank, reciprocalRankFusion } from "../cognitive/retrieval";
import { jevModelFor, parseJevBody } from "../services/jevClient";

const chunks: DreamChunk[] = [
  { id: "a", index: 0, text: "Hey everyone, mic check, can you hear me?" },
  {
    id: "b",
    index: 1,
    text: "Should the billing ledger use Postgres or Mongo?",
  },
  {
    id: "c",
    index: 2,
    text: "Definitely the first one, strict ACID matters most.",
  },
  { id: "d", index: 3, text: "Awesome, catch you Monday!" },
];
const SCORES: Record<string, number> = {
  c0: 0.06,
  c1: 0.2,
  c2: 0.95,
  c3: 0.18,
};

const fakeJev = async (req: { questions: Record<string, unknown> }) => ({
  answers: Object.fromEntries(
    Object.keys(req.questions).map((k) => [k, SCORES[k] ?? 0]),
  ),
  inputTokens: 100,
  outputTokens: 0,
  model: "jev-test",
});

const emptyResult: CognitiveExtractionResult = {
  claims: [],
  memoryRelationships: [],
  entityRelationships: [],
  mutations: [],
  evidence: [],
};

describe("dreaming config", () => {
  test("env and overrides layer over defaults", () => {
    const config = resolveDreamingConfig(
      { DREAM_FILTER: "llm", DREAM_FILTER_THRESHOLD: "0.5", LLM_MODEL: "m1" },
      { retrieval: { topK: 3 } },
    );
    expect(config.filter.strategy).toBe("llm");
    expect(config.filter.threshold).toBe(0.5);
    expect(config.consolidation.model).toBe("m1");
    expect(config.retrieval.topK).toBe(3);
    expect(config.retrieval.strategy).toBe(
      DEFAULT_DREAMING_CONFIG.retrieval.strategy,
    );
  });

  test("invalid values are rejected", () => {
    expect(() =>
      mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, {
        filter: { threshold: 2 },
      }),
    ).toThrow();
  });
});

describe("noise gate", () => {
  test("batches carry read-only anchors per window", () => {
    const batches = planBatches(chunks, 2, "prev_curr_next");
    expect(batches[0]?.before).toBeUndefined();
    expect(batches[0]?.after?.id).toBe("c");
    expect(batches[1]?.before?.id).toBe("b");
    expect(planBatches(chunks, 2, "curr")[1]?.before).toBeUndefined();
  });

  test("none keeps everything without model calls", async () => {
    const result = await filterChunks(
      { topic: null, chunks },
      { ...DEFAULT_DREAMING_CONFIG.filter, strategy: "none" },
    );
    expect(result.decisions.every((d) => d.kept && d.score === null)).toBe(
      true,
    );
    expect(result.usage).toHaveLength(0);
  });

  test("jev scores against the threshold", async () => {
    const result = await filterChunks(
      { topic: "DB choice", chunks },
      DEFAULT_DREAMING_CONFIG.filter,
      { jev: fakeJev },
    );
    expect(
      result.decisions.filter((d) => d.kept).map((d) => d.chunkId),
    ).toEqual(["c"]);
    expect(result.usage[0]?.calls).toBe(1);
  });

  test("fails open on errors", async () => {
    const result = await filterChunks(
      { topic: null, chunks },
      DEFAULT_DREAMING_CONFIG.filter,
      {
        jev: async () => {
          throw new Error("timeout");
        },
      },
    );
    expect(result.decisions.every((d) => d.kept && d.score === null)).toBe(
      true,
    );
    expect(result.errors).toEqual(["timeout"]);
  });
});

describe("context prep", () => {
  const decisions = [
    { chunkId: "a", score: 0.1, kept: false },
    { chunkId: "b", score: 0.2, kept: false },
    { chunkId: "c", score: 0.9, kept: true },
    { chunkId: "d", score: 0.9, kept: true },
  ];

  test("attaches the filtered predecessor as read-only context", () => {
    const units = buildExtractionUnits(
      { topic: "DB", chunks, decisions },
      DEFAULT_DREAMING_CONFIG.context,
      "batch",
    );
    expect(units).toHaveLength(1);
    expect(units[0]?.prevContext?.id).toBe("b");
    expect(units[0]?.chunks.map((c) => c.id)).toEqual(["c", "d"]);
    expect(unitText(units[0] as never)).toContain("[chunk 2]");
  });

  test("per_chunk grouping and switches", () => {
    const units = buildExtractionUnits(
      { topic: "DB", chunks, decisions },
      { includeTopic: false, attachPrevChunk: false, maxGroupTokens: 3000 },
      "per_chunk",
    );
    expect(units).toHaveLength(2);
    expect(units.every((u) => u.prevContext === null && u.topic === null)).toBe(
      true,
    );
  });
});

describe("retrieval", () => {
  test("bm25 ranks exact terms first", () => {
    const ranked = bm25Rank("Docling parser", [
      { id: "1", text: "User likes coffee" },
      { id: "2", text: "The parser uses Docling for PDFs" },
    ]);
    expect(ranked).toEqual(["2"]);
  });

  test("rrf fuses lists and appends pinned ids", () => {
    const fused = reciprocalRankFusion(
      [
        ["x", "y"],
        ["y", "z"],
      ],
      { k: 60, topK: 2, pinned: ["r"] },
    );
    expect(fused).toEqual(["y", "x", "r"]);
  });
});

describe("evidence and jev client", () => {
  test("resolves excerpts to their chunk and offsets", () => {
    const [ev] = resolveEvidence(
      [{ claimTempId: "t", excerpt: "strict ACID" }],
      chunks,
    );
    expect(ev?.chunkId).toBe("c");
    expect(ev?.startOffset).toBe(chunks[2]?.text.indexOf("strict ACID"));
  });

  test("parses both provider bodies", () => {
    expect(parseJevBody({ answers: { q: { noul: 0.9 } } }).answers.q).toBe(0.9);
    expect(
      parseJevBody({
        result: { answers: { q: { noul: 0.2 } }, usage: { input_tokens: 5 } },
      }).inputTokens,
    ).toBe(5);
    expect(jevModelFor("aiml", "typesafe/jev-1.14.0")).toBe(
      "typesafe/jev-1.14",
    );
    expect(jevModelFor("typesafe", "typesafe/jev-1.14.0")).toBe("jev-1.14.0");
  });
});

describe("pipeline", () => {
  test("skips the LLM when every chunk is filtered", async () => {
    let calls = 0;
    const outcome = await runDreamPipeline(
      { topic: null, chunks: chunks.filter((c) => c.id !== "c") },
      DEFAULT_DREAMING_CONFIG,
      {
        jev: fakeJev,
        retrieve: async () => [],
        extract: async () => {
          calls++;
          return emptyResult;
        },
      },
    );
    expect(outcome.units).toHaveLength(0);
    expect(calls).toBe(0);
  });

  test("passes topic and prev context to the extractor", async () => {
    const seen: unknown[] = [];
    await runDreamPipeline({ topic: "DB", chunks }, DEFAULT_DREAMING_CONFIG, {
      jev: fakeJev,
      retrieve: async () => [],
      extract: async (_text, _c, options) => {
        seen.push(options);
        return emptyResult;
      },
    });
    expect(seen[0]).toMatchObject({
      topic: "DB",
      prevContext: chunks[1]?.text,
    });
  });
});
