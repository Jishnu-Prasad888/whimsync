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
  buildJevBatchPayload,
  type DreamChunk,
  filterChunks,
  JEV_NOISE_RUBRICS,
  planBatches,
} from "../cognitive/noiseGate";
import { bm25Rank, reciprocalRankFusion } from "../cognitive/retrieval";
import {
  createJevClient,
  type JevRequest,
  parseJevBody,
} from "../services/jevClient";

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

const SCORE_BY_TEXT: Record<string, number> = {
  [chunks[0].text]: 0.06,
  [chunks[1].text]: 0.2,
  [chunks[2].text]: 0.95,
  [chunks[3].text]: 0.18,
};

const fakeJev = async (req: JevRequest) => {
  const state = req.state as { chunks: string[] };
  return {
    answers: Object.fromEntries(
      Object.keys(req.questions).map((k) => {
        const idx = Number(k.replace("chunk_", ""));
        const text = state.chunks[idx] ?? "";
        return [k, SCORE_BY_TEXT[text] ?? 0];
      }),
    ),
    inputTokens: 100,
    outputTokens: 0,
    model: "jev-test",
  };
};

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
      {
        DREAM_FILTER_THRESHOLD: "0.5",
        DREAM_FILTER_CONCURRENCY: "3",
        JEV_MODEL: "jev-1.15.0",
        LLM_MODEL: "m1",
      },
      { retrieval: { topK: 3 } },
    );
    expect(config.filter.threshold).toBe(0.5);
    expect(config.filter.concurrency).toBe(3);
    expect(config.filter.jevModel).toBe("jev-1.15.0");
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
  test("splits chunks into index-ordered batches and builds TypeSafe Jev payload", () => {
    const batches = planBatches([chunks[2], chunks[0], chunks[1]], 2);
    expect(batches).toHaveLength(2);
    expect(batches[0]?.map((c) => c.id)).toEqual(["a", "b"]);
    expect(batches[1]?.map((c) => c.id)).toEqual(["c"]);

    const payload = buildJevBatchPayload(batches[0] as DreamChunk[]);
    expect(payload.state).toEqual({
      chunks: [chunks[0].text, chunks[1].text],
      rubrics: JEV_NOISE_RUBRICS,
    });
    expect(payload.questions).toEqual({
      chunk_0: {
        type: "noul",
        instructions: {
          question: "`rubrics.question`",
          focus: "`rubrics.focus`",
          chunk: "`chunks[0]`",
        },
        criteria: {
          true: "`rubrics.true`",
          false: "`rubrics.false`",
        },
      },
      chunk_1: {
        type: "noul",
        instructions: {
          question: "`rubrics.question`",
          focus: "`rubrics.focus`",
          chunk: "`chunks[1]`",
        },
        criteria: {
          true: "`rubrics.true`",
          false: "`rubrics.false`",
        },
      },
    });
  });

  test("jev scores against the threshold across batches", async () => {
    const seenRequests: JevRequest[] = [];
    const result = await filterChunks(
      { chunks },
      { ...DEFAULT_DREAMING_CONFIG.filter, batchSize: 2 },
      {
        jev: async (req) => {
          seenRequests.push(req);
          return fakeJev(req);
        },
      },
    );
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]?.model).toBe("jev-latest");
    expect(
      result.decisions.filter((d) => d.kept).map((d) => d.chunkId),
    ).toEqual(["c"]);
    expect(result.usage[0]?.calls).toBe(2);
  });

  test("fails open on errors and non-finite scores", async () => {
    const result = await filterChunks(
      { chunks },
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

    const nanResult = await filterChunks(
      { chunks: [chunks[0]] },
      { ...DEFAULT_DREAMING_CONFIG.filter, failOpen: true },
      {
        jev: async () => ({
          answers: { chunk_0: Number.NaN },
          inputTokens: 1,
          outputTokens: 0,
          model: "jev-latest",
        }),
      },
    );
    expect(nanResult.decisions).toEqual([
      { chunkId: "a", score: null, kept: true },
    ]);
  });

  test("caps concurrent Jev batch requests and preserves decision order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const result = await filterChunks(
      { chunks },
      { ...DEFAULT_DREAMING_CONFIG.filter, batchSize: 1, concurrency: 2 },
      {
        jev: async (req) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          inFlight--;
          return fakeJev(req);
        },
      },
    );

    expect(maxInFlight).toBe(2);
    expect(result.decisions.map((d) => d.chunkId)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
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
      { chunks, decisions },
      DEFAULT_DREAMING_CONFIG.context,
    );
    expect(units).toHaveLength(1);
    expect(units[0]?.prevContext?.id).toBe("b");
    expect(units[0]?.chunks.map((c) => c.id)).toEqual(["c", "d"]);
    expect(unitText(units[0] as never)).toContain("[chunk 2]");
  });

  test("does not split on filtered chunks and batches up to maxGroupChunks", () => {
    const gapDecisions = [
      { chunkId: "a", score: 0.9, kept: true },
      { chunkId: "b", score: 0.1, kept: false },
      { chunkId: "c", score: 0.9, kept: true },
      { chunkId: "d", score: 0.9, kept: true },
    ];
    const combined = buildExtractionUnits(
      { chunks, decisions: gapDecisions },
      { attachPrevChunk: false, maxGroupChunks: 25 },
    );
    expect(combined).toHaveLength(1);
    expect(combined[0]?.chunks.map((c) => c.id)).toEqual(["a", "c", "d"]);
    expect(combined[0]?.prevContext).toBeNull();

    const split = buildExtractionUnits(
      { chunks, decisions: gapDecisions },
      { attachPrevChunk: false, maxGroupChunks: 2 },
    );
    expect(split).toHaveLength(2);
    expect(split[0]?.chunks.map((c) => c.id)).toEqual(["a", "c"]);
    expect(split[1]?.chunks.map((c) => c.id)).toEqual(["d"]);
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

  test("parses TypeSafe Jev response and posts to /v1/systemone", async () => {
    expect(
      parseJevBody({
        answers: { chunk_0: { noul: 0.9 } },
        usage: { input_tokens: 5, output_tokens: 1 },
      }),
    ).toEqual({
      answers: { chunk_0: 0.9 },
      inputTokens: 5,
      outputTokens: 1,
      model: undefined,
    });

    let calledUrl = "";
    let calledInit: RequestInit | undefined;
    const client = createJevClient(
      {
        TYPESAFE_API_KEY: "ts-secret",
        TYPESAFE_BASE_URL: "https://api.typesafe.ai/",
      },
      (async (url: string | URL | Request, init?: RequestInit) => {
        calledUrl = String(url);
        calledInit = init;
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: { chunk_0: { noul: 0.82 } },
            usage: { input_tokens: 12, output_tokens: 2 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    );

    const payload = buildJevBatchPayload([chunks[2] as DreamChunk]);
    const res = await client({
      model: "jev-latest",
      ...payload,
      timeoutMs: 3000,
    });

    expect(calledUrl).toBe("https://api.typesafe.ai/v1/systemone");
    expect(calledInit?.headers).toMatchObject({
      Authorization: "Bearer ts-secret",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calledInit?.body))).toEqual({
      model: "jev-latest",
      ...payload,
    });
    expect(res).toEqual({
      answers: { chunk_0: 0.82 },
      inputTokens: 12,
      outputTokens: 2,
      model: "jev-latest",
    });
  });
});

describe("pipeline", () => {
  test("skips the LLM when every chunk is filtered", async () => {
    let calls = 0;
    const outcome = await runDreamPipeline(
      { chunks: chunks.filter((c) => c.id !== "c") },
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

  test("passes prev context to the extractor", async () => {
    const seen: unknown[] = [];
    await runDreamPipeline({ chunks }, DEFAULT_DREAMING_CONFIG, {
      jev: fakeJev,
      retrieve: async () => [],
      extract: async (_text, _c, options) => {
        seen.push(options);
        return emptyResult;
      },
    });
    expect(seen[0]).toMatchObject({
      prevContext: chunks[1]?.text,
    });
  });
});
