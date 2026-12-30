import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { db, eq, schema } from "@whimsync/db";
import {
  fuseCandidates,
  loadRanked,
  type SearchParams,
  SearchUnavailableError,
  searchMemories,
} from "../search";

const DIMENSIONS = 768;

/** Unit vector whose cosine similarity to `QUERY` is `similarity`. */
function vectorAt(similarity: number): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  v[0] = similarity;
  v[1] = Math.sqrt(1 - similarity ** 2);
  return v;
}
const QUERY = vectorAt(1);
const embed = async () => QUERY;
const embedFails = async (): Promise<number[]> => {
  throw new Error("embedding down");
};

const userId = `retrieval-test-${crypto.randomUUID()}`;
let orgId: string;

/** A new workspace with one source, so tests do not see each other's rows. */
async function seedWorkspace(metadata: Record<string, unknown> = {}) {
  const [workspace] = await db
    .insert(schema.workspaces)
    .values({ orgId, slug: `ws-${crypto.randomUUID()}`, name: "Test" })
    .returning();
  const workspaceId = workspace.id;
  let nextChunk = 0;

  const addSource = async (meta: Record<string, unknown>, title?: string) => {
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId, workspaceId, metadata: meta, title })
      .returning();
    return source.id;
  };
  const sourceId = await addSource(metadata, "Main source");

  const addClaim = async (
    content: string,
    similarity: number | null,
    values: Partial<typeof schema.memoryClaims.$inferInsert> = {},
  ) => {
    const [claim] = await db
      .insert(schema.memoryClaims)
      .values({
        orgId,
        workspaceId,
        sourceId,
        content,
        kind: "fact",
        status: "active",
        metadata,
        embedding: similarity === null ? null : vectorAt(similarity),
        ...values,
      })
      .returning();
    return claim.id;
  };
  const addChunk = async (
    rawText: string,
    similarity: number | null,
    values: Partial<typeof schema.chunks.$inferInsert> = {},
  ) => {
    const [chunk] = await db
      .insert(schema.chunks)
      .values({
        orgId,
        workspaceId,
        sourceId,
        chunkIndex: nextChunk++,
        chunkEndOffset: rawText.length,
        rawText,
        status: "completed",
        embedding: similarity === null ? null : vectorAt(similarity),
        ...values,
      })
      .returning();
    return chunk.id;
  };
  const cite = (claimId: string, chunkId: string) =>
    db.insert(schema.evidence).values({ claimId, chunkId, excerpt: "cited" });
  const search = (params: Partial<SearchParams> = {}, embedQuery = embed) =>
    searchMemories(
      { workspaceId, query: "zebra", limit: 10, ...params },
      embedQuery,
    );

  return { workspaceId, sourceId, addSource, addClaim, addChunk, cite, search };
}

const past = new Date(Date.now() - 60_000);
const future = new Date(Date.now() + 3_600_000);

beforeAll(async () => {
  await db
    .insert(schema.users)
    .values({ id: userId, email: `${userId}@whimsync.test` });
  const [org] = await db
    .insert(schema.orgs)
    .values({ name: "Retrieval Test Org" })
    .returning();
  orgId = org.id;
});

afterAll(async () => {
  await db.delete(schema.orgs).where(eq(schema.orgs.id, orgId));
  await db.delete(schema.users).where(eq(schema.users.id, userId));
});

describe("searchMemories", () => {
  test("ranks claims and chunks in one list, in one result shape", async () => {
    const ws = await seedWorkspace({ team: "a" });
    const occurredAt = new Date("2026-01-02T00:00:00Z");
    const claim = await ws.addClaim("The zebra is striped", 0.9, {
      occurredAt,
    });
    const chunk = await ws.addChunk("Unrelated words", 0.95);
    const weak = await ws.addClaim("Nothing alike", 0.1);

    const { results, degraded } = await ws.search();
    expect(degraded).toBe(false);
    // The claim is second by vector but also matches the keyword
    expect(results.map((r) => r.id)).toEqual([claim, chunk, weak]);
    expect(results[0]).toMatchObject({
      type: "claim",
      sourceId: ws.sourceId,
      sourceTitle: "Main source",
      content: "The zebra is striped",
      metadata: { team: "a" },
      occurredAt,
      hasOutdatedFacts: false,
    });
    expect(results[0].createdAt).toBeInstanceOf(Date);
    expect(results[0].similarity).toBeCloseTo(0.9, 4);
    expect(results[1]).toMatchObject({
      type: "chunk",
      content: "Unrelated words",
      metadata: { team: "a" },
      occurredAt: null,
    });
  });

  test("finds chunks by text or heading, and computes similarity for keyword-only hits", async () => {
    const ws = await seedWorkspace();
    const text = await ws.addChunk("A zebra crossing", null);
    const heading = await ws.addChunk("Other words", 0.3, {
      headingPath: "Animals > Zebra",
    });
    const { results } = await ws.search();
    expect(results.map((r) => r.id).sort()).toEqual([text, heading].sort());
    expect(results.find((r) => r.id === text)?.similarity).toBeNull();
    expect(results.find((r) => r.id === heading)?.similarity).toBeCloseTo(
      0.3,
      4,
    );
  });

  test("returns only live claims and indexed chunks of the workspace", async () => {
    const ws = await seedWorkspace();
    const other = await seedWorkspace();
    await other.addClaim("zebra elsewhere", 1);
    await other.addChunk("zebra elsewhere", 1);
    for (const status of [
      "pending_review",
      "superseded",
      "retracted",
      "expired",
    ] as const) {
      await ws.addClaim(`zebra ${status}`, 1, { status });
    }
    await ws.addClaim("zebra past its time", 1, { forgetAfter: past });
    await ws.addChunk("zebra unfinished", 1, { status: "pending" });
    await ws.addChunk("zebra failed", 1, { status: "failed" });
    const live = await ws.addClaim("zebra for now", 1, { forgetAfter: future });

    const { results } = await ws.search();
    expect(results.map((r) => r.id)).toEqual([live]);
  });

  test("filters by source and by exact metadata, for claims and chunks", async () => {
    const meta = { team: "a", tags: ["x"] };
    const ws = await seedWorkspace(meta);
    const claim = await ws.addClaim("zebra", 0.9);
    const chunk = await ws.addChunk("zebra", 0.9);
    const otherMeta = { team: "a", tags: ["x", "y"], extra: { a: 1, b: 2 } };
    const otherSource = await ws.addSource(otherMeta);
    const otherClaim = await ws.addClaim("zebra", 0.9, {
      sourceId: otherSource,
      metadata: otherMeta,
    });
    const otherChunk = await ws.addChunk("zebra", 0.9, {
      sourceId: otherSource,
    });

    const ids = async (filters: SearchParams["filters"]) =>
      (await ws.search({ filters })).results.map((r) => r.id).sort();
    const first = [claim, chunk].sort();
    const second = [otherClaim, otherChunk].sort();

    expect(await ids({ sourceIds: [ws.sourceId] })).toEqual(first);
    expect(await ids({ sourceIds: [ws.sourceId, otherSource] })).toEqual(
      [...first, ...second].sort(),
    );
    expect(await ids({ sourceIds: [] })).toEqual([]);
    expect(await ids({ metadata: { team: "a" } })).toEqual(
      [...first, ...second].sort(),
    );
    // Containment alone would also match ["x", "y"]
    expect(await ids({ metadata: { tags: ["x"] } })).toEqual(first);
    expect(await ids({ metadata: { extra: { a: 1 } } })).toEqual([]);
    expect(await ids({ metadata: { extra: { b: 2, a: 1 } } })).toEqual(second);
    expect(await ids({ metadata: { team: "a", missing: 1 } })).toEqual([]);
    expect(
      await ids({ sourceIds: [ws.sourceId], metadata: { tags: ["x", "y"] } }),
    ).toEqual([]);
    expect(await ids({ metadata: {} })).toEqual([...first, ...second].sort());
  });

  test("applies the minimum similarity to keyword matches too", async () => {
    const ws = await seedWorkspace();
    const near = await ws.addClaim("near", 0.8);
    await ws.addClaim("zebra", 0.2);
    const { results } = await ws.search({ minSimilarity: 0.5 });
    expect(results.map((r) => r.id)).toEqual([near]);
  });

  test("falls back to keywords when embedding fails", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const ws = await seedWorkspace();
      const claim = await ws.addClaim("a zebra", 0.1);
      await ws.addClaim("close but no keyword", 1);
      const { results, degraded } = await ws.search(
        { minSimilarity: 0.9 },
        embedFails,
      );
      expect(degraded).toBe(true);
      expect(results.map((r) => r.id)).toEqual([claim]);
      expect(results[0].similarity).toBeNull();
      await expect(ws.search({ query: "?!" }, embedFails)).rejects.toThrow(
        SearchUnavailableError,
      );
    } finally {
      log.mockRestore();
    }
  });

  test("puts the claim first when a claim and a chunk tie without similarity", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const ws = await seedWorkspace();
      // Ids that would sort every chunk first
      const id = (prefix: string) => prefix + crypto.randomUUID().slice(1);
      for (const content of ["zebra", "zebra and many other longer words"]) {
        await ws.addClaim(content, null, { id: id("f") });
        await ws.addChunk(content, null, { id: id("0") });
      }
      const { results } = await ws.search({}, embedFails);
      expect(results.map((r) => r.type)).toEqual([
        "claim",
        "chunk",
        "claim",
        "chunk",
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("outdated facts in chunks", () => {
  test("drops, flags or keeps a chunk by the state of the claims citing it", async () => {
    const ws = await seedWorkspace();
    const chunkCitedBy = async (
      name: string,
      claims: Partial<typeof schema.memoryClaims.$inferInsert>[],
    ) => {
      const chunk = await ws.addChunk(`zebra ${name}`, 0.5);
      for (const values of claims) {
        await ws.cite(await ws.addClaim("cited fact", null, values), chunk);
      }
      return chunk;
    };
    const superseded = { status: "superseded" } as const;
    const pending = { status: "pending_review" } as const;

    await chunkCitedBy("superseded", [superseded]);
    await chunkCitedBy("retracted", [{ status: "retracted" }]);
    await chunkCitedBy("expired", [{ status: "expired" }]);
    await chunkCitedBy("past forget_after", [{ forgetAfter: past }]);
    await chunkCitedBy("superseded and pending", [superseded, pending]);
    const kept = {
      mixed: await chunkCitedBy("mixed", [superseded, {}]),
      current: await chunkCitedBy("current", [{}, { forgetAfter: future }]),
      uncited: await chunkCitedBy("uncited", []),
      pending: await chunkCitedBy("pending", [pending]),
    };

    const { results } = await ws.search({ limit: 50 });
    const flags = Object.fromEntries(
      results
        .filter((r) => r.type === "chunk")
        .map((r) => [r.id, r.hasOutdatedFacts]),
    );
    expect(flags).toEqual({
      [kept.mixed]: true,
      [kept.current]: false,
      [kept.uncited]: false,
      [kept.pending]: false,
    });
  });

  test("fills the limit with the next candidates", async () => {
    const ws = await seedWorkspace();
    const outdated = await ws.addChunk("first", 0.9);
    await ws.cite(
      await ws.addClaim("old", null, { status: "superseded" }),
      outdated,
    );
    const next = await ws.addChunk("second", 0.8);
    await ws.addChunk("third", 0.7);
    const { results } = await ws.search({ limit: 1 });
    expect(results.map((r) => r.id)).toEqual([next]);
  });

  test("reuses precomputed distances and still computes missing ones", async () => {
    const ws = await seedWorkspace();
    const fromVector = await ws.addClaim("alpha", 0.2);
    const fromBm25 = await ws.addClaim("zebra", 0.8);
    const scores = new Map([
      [`claim:${fromVector}`, 1 / 61],
      [`claim:${fromBm25}`, 1 / 61],
    ]);
    const results = await loadRanked(scores, {
      workspaceId: ws.workspaceId,
      limit: 10,
      queryEmbedding: QUERY,
      knownDistances: new Map([[`claim:${fromVector}`, 0.05]]),
    });
    expect(results.map((r) => r.id)).toEqual([fromVector, fromBm25]);
    expect(results[0].similarity).toBeCloseTo(0.95, 4);
    expect(results[1].similarity).toBeCloseTo(0.8, 4);
  });

  test("fills a limit across tied score groups without splitting a tie group", async () => {
    const ws = await seedWorkspace();
    const lowSim = await ws.addClaim("zebra low", 0.2);
    const highSim = await ws.addClaim("zebra high", 0.9);
    const outdated = await ws.addChunk("outdated", 0.95);
    await ws.cite(
      await ws.addClaim("old", null, { status: "superseded" }),
      outdated,
    );
    const scores = new Map([
      [`chunk:${outdated}`, 1 / 61],
      [`claim:${lowSim}`, 1 / 62],
      [`claim:${highSim}`, 1 / 62],
    ]);
    const results = await loadRanked(scores, {
      workspaceId: ws.workspaceId,
      limit: 1,
      queryEmbedding: QUERY,
    });
    expect(results.map((r) => r.id)).toEqual([highSim]);
  });

  test("drops a claim superseded between search and load", async () => {
    const ws = await seedWorkspace();
    const claim = await ws.addClaim("zebra", 0.9);
    const scores = fuseCandidates({
      claimVector: [{ id: claim, distance: 0.1 }],
      chunkVector: [],
      claimBm25: [],
      chunkBm25: [],
    });
    const load = () =>
      loadRanked(scores, {
        workspaceId: ws.workspaceId,
        limit: 10,
        queryEmbedding: QUERY,
      });
    expect(await load()).toHaveLength(1);
    await db
      .update(schema.memoryClaims)
      .set({ status: "superseded" })
      .where(eq(schema.memoryClaims.id, claim));
    expect(await load()).toHaveLength(0);
  });
});
