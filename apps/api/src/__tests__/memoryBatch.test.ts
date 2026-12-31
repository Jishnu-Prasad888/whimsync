import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { asc, db, eq, schema } from "@whimsync/db";
import { chunkingQueue } from "../lib/queue";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
afterAll(() => f.cleanup());

const sourceCount = async () =>
  (
    await db
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(eq(schema.sources.workspaceId, f.scope.workspaceId))
  ).length;

describe("POST /v1/memories/batch", () => {
  let add: Mock<typeof chunkingQueue.add>;
  beforeEach(() => {
    add = spyOn(chunkingQueue, "add").mockResolvedValue({} as never);
  });
  afterEach(() => {
    add.mockRestore();
  });

  const batch = (items: unknown, body: object = {}, userId?: string) =>
    f.request("POST", "/memories/batch", { body: { items, ...body }, userId });

  test("returns results in order, and appends to a repeated customId", async () => {
    const existing = await f.addSource();
    const { status, json } = await batch([
      { text: "First", customId: "chat" },
      { text: "Second", sourceId: existing.id, metadata: { a: 1 } },
      { text: "Third", customId: "chat" },
      { text: "Fourth" },
    ]);
    expect(status).toBe(202);
    const { results } = json.data;
    expect(results.map((r: Json) => [r.status, r.error])).toEqual(
      Array(4).fill(["accepted", null]),
    );
    expect(results[1].sourceId).toBe(existing.id);
    expect(results[2].sourceId).toBe(results[0].sourceId);
    expect(results[3].sourceId).not.toBe(results[0].sourceId);
    expect(add).toHaveBeenCalledTimes(4);
    const texts = await db
      .select({ text: schema.ingestions.rawText })
      .from(schema.ingestions)
      .where(eq(schema.ingestions.sourceId, results[0].sourceId))
      .orderBy(asc(schema.ingestions.createdAt));
    expect(texts.map((row) => row.text)).toEqual(["First", "Third"]);
    for (const { ingestionId } of results) {
      expect((await f.get(`/ingestions/${ingestionId}`)).status).toBe(200);
    }
  });

  test("rejects the whole request before storing anything", async () => {
    const source = await f.addSource({ customId: "both-names" });
    const foreign = await f.addSource({}, f.otherScope);
    const before = await sourceCount();
    const ok = { text: "Fine" };
    for (const [items, expected] of [
      [[ok, { text: " " }], 400],
      [[ok, { text: "x", workspace: "other" }], 400],
      [[ok, { text: "x", sourceId: source.id, customId: "c" }], 400],
      [[ok, { text: "x", sourceId: crypto.randomUUID() }], 404],
      [[ok, { text: "x", sourceId: foreign.id }], 404],
      [[], 400],
      [Array(101).fill(ok), 400],
      // Replace mixed with others, by either name of the source
      [
        [
          { text: "a", customId: "new" },
          { text: "b", customId: "new", mode: "replace" },
        ],
        400,
      ],
      [
        [
          { text: "a", customId: "both-names", mode: "replace" },
          { text: "b", sourceId: source.id },
        ],
        400,
      ],
    ] as const) {
      expect((await batch(items)).status).toBe(expected);
    }
    expect(await sourceCount()).toBe(before);
    expect(add).not.toHaveBeenCalled();
    const alone = [{ text: "b", sourceId: source.id, mode: "replace" }];
    expect((await batch(alone)).status).toBe(202);
  });

  test("reports items from a queue failure on as failed", async () => {
    add.mockResolvedValueOnce({} as never).mockRejectedValue(new Error("down"));
    const before = await sourceCount();
    const items = ["a", "b", "c"].map((text) => ({ text }));
    const { status, json } = await batch(items);
    expect(status).toBe(202);
    const { results } = json.data;
    expect(results.map((r: Json) => r.status)).toEqual([
      "accepted",
      "failed",
      "failed",
    ]);
    expect(results[1].error.code).toBe("SERVICE_UNAVAILABLE");
    // Stored and marked, while the last was not tried
    const failed = await f.get(`/ingestions/${results[1].ingestionId}`);
    expect(failed.json.data.status).toBe("failed");
    expect(results[2].ingestionId).toBeNull();
    expect(add).toHaveBeenCalledTimes(2);
    expect(await sourceCount()).toBe(before + 2);

    expect((await batch(items)).status).toBe(503);
  });

  test("checks access and the body size", async () => {
    const items = [{ text: "Hi" }];
    const other = { workspace: "other" };
    expect((await batch(items, other, f.memberId)).status).toBe(403);
    expect((await batch(items, { workspace: undefined })).status).toBe(400);
    const big = Array(100).fill({
      text: "x",
      metadata: { a: "y".repeat(6e4) },
    });
    expect((await batch(big)).status).toBe(413);
  });
});
