import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, schema, sql } from "@whimsync/db";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;
let sourceId: string;

beforeAll(async () => {
  f = await createWorkspaceFixture();
  sourceId = (await f.addSource()).id;
});
afterAll(() => f.cleanup());

async function addEntity(
  name: string,
  values: Partial<typeof schema.entities.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.entities)
    .values({
      ...f.scope,
      canonicalName: name,
      normalizedName: schema.normalizeEntityName(name),
      ...values,
    })
    .returning();
  return row.id;
}

async function link(
  sourceClaimId: string,
  subjectEntityId: string,
  values: Partial<typeof schema.entityRelationships.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.entityRelationships)
    .values({
      ...f.scope,
      sourceClaimId,
      subjectEntityId,
      predicate: "uses",
      ...(values.objectEntityId ? {} : { objectLiteral: "tea" }),
      ...values,
    })
    .returning();
  return row;
}

const names = async (query: Record<string, string> = {}) =>
  (await f.get("/entities", query)).json.data.entities.map((e: Json) => e.name);

describe("GET /v1/entities", () => {
  test("lists entities of current memories with their count", async () => {
    const ada = await addEntity("Ada");
    const acme = await addEntity("Acme", { type: "project" });
    const unused = await addEntity("Unused");
    const one = await f.addClaim(sourceId);
    const two = await f.addClaim(sourceId);
    await link(one.id, ada);
    await link(one.id, ada, { objectLiteral: "chess" });
    await link(two.id, ada, { objectEntityId: acme, predicate: "works_on" });
    for (const values of [
      { status: "superseded" },
      { status: "retracted" },
      { status: "pending_review" },
      { forgetAfter: new Date(Date.now() - 1000) },
    ] as const) {
      const claim = await f.addClaim(sourceId, values);
      await link(claim.id, unused);
      await link(claim.id, ada);
    }
    const closed = await link(one.id, unused);
    await db
      .update(schema.entityRelationships)
      .set({ txExpiredAt: sql`now()` })
      .where(sql`${schema.entityRelationships.id} = ${closed.id}`);

    const { status, json } = await f.get("/entities");
    expect(status).toBe(200);
    expect(json.data.nextCursor).toBeNull();
    expect(json.data.entities).toMatchObject([
      { id: acme, name: "Acme", type: "project", memoryCount: 1 },
      { id: ada, name: "Ada", type: "concept", aliases: [], memoryCount: 2 },
    ]);
    expect(Object.keys(json.data.entities[0]).sort()).toEqual([
      "aliases",
      "firstSeenAt",
      "id",
      "lastSeenAt",
      "memoryCount",
      "name",
      "type",
    ]);
  });

  test("filters by type and name, taking wildcards literally", async () => {
    const claim = await f.addClaim(sourceId);
    await link(claim.id, await addEntity("100% Café", { aliases: ["Kaffee"] }));
    expect(await names({ type: "project" })).toEqual(["Acme"]);
    expect(await names({ type: "nothing" })).toEqual([]);
    expect(await names({ name: "AD" })).toEqual(["Ada"]);
    expect(await names({ name: "%" })).toEqual(["100% Café"]);
    expect(await names({ name: "_" })).toEqual([]);
    expect(await names({ name: "kaff" })).toEqual(["100% Café"]);
  });

  test("pages through every entity once", async () => {
    const claim = await f.addClaim(sourceId);
    for (const name of ["Émile", "bob", "Zoë", "a-b", "ab", "日本"]) {
      await link(claim.id, await addEntity(name));
    }
    const all = await names({ limit: "100" });
    expect(all).toHaveLength(9);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { json }: { json: Json } = await f.get("/entities", {
        limit: "2",
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...json.data.entities.map((e: Json) => e.name));
      cursor = json.data.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
  });

  test("400s on a bad query", async () => {
    for (const query of [{ cursor: "!" }, { kind: "x" }, { name: " " }]) {
      const { status } = await f.get("/entities", query as never);
      expect(status).toBe(400);
    }
  });
});
