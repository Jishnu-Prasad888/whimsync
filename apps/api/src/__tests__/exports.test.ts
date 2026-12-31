import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { db, eq, schema } from "@whimsync/db";
import { exportQueue } from "../lib/queue";
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from "./workspaceFixture";

const jobs = schema.exports;
let f: WorkspaceFixture;
// No worker runs here, and a job must not reach one
const add = spyOn(exportQueue, "add");

beforeAll(async () => {
  f = await createWorkspaceFixture();
  add.mockImplementation(async () => ({}) as never);
});
afterEach(async () => {
  add.mockClear();
  await db.delete(jobs).where(eq(jobs.orgId, f.scope.orgId));
});
afterAll(async () => {
  add.mockRestore();
  await f.cleanup();
});

const start = (body: object = {}, userId?: string) =>
  f.request("POST", "/exports", {
    body: { workspace: f.slug, ...body },
    userId,
  });
const setRole = (role: "viewer" | "editor" | "admin") =>
  db
    .update(schema.workspacePermissions)
    .set({ role })
    .where(eq(schema.workspacePermissions.userId, f.memberId));

describe("Exports", () => {
  test("start one at a time per workspace", async () => {
    const { status, json } = await start();
    expect(status).toBe(202);
    expect(json.data).toMatchObject({ status: "queued" });
    expect(add.mock.calls[0][1]).toEqual({ exportId: json.data.id });

    expect((await start()).status).toBe(409);
    expect((await start({ workspace: "other" })).status).toBe(202);
    await db
      .update(jobs)
      .set({ status: "failed" })
      .where(eq(jobs.id, json.data.id));
    expect((await start({ includeInactive: true })).status).toBe(202);
    expect((await start({ workspace: undefined })).status).toBe(400);
    expect((await start({ includeInactive: "yes" })).status).toBe(400);
  });

  test("fail when the queue is unreachable, without blocking the next", async () => {
    add.mockImplementationOnce(() => Promise.reject(new Error("redis host")));
    const { status, json } = await start();
    expect(status).toBe(503);
    expect(JSON.stringify(json)).not.toContain("redis host");
    const [row] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.orgId, f.scope.orgId));
    expect(row.status).toBe("failed");
    expect((await start()).status).toBe(202);
  });

  test("are for workspace admins", async () => {
    const elsewhere = { workspace: "other" };
    for (const role of ["viewer", "editor"] as const) {
      await setRole(role);
      expect((await start(elsewhere, f.memberId)).status).toBe(403);
    }
    await setRole("admin");
    expect((await start(elsewhere, f.memberId)).status).toBe(202);
    await setRole("viewer");
  });
});
