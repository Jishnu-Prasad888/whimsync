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
import { MAX_FILE_SIZE_BYTES, MAX_FILES_PER_REQUEST } from "@whimsync/core";
import { db, schema } from "@whimsync/db";
import { eq } from "drizzle-orm";
import server, { app } from "../index";
import { chunkingQueue, documentParsingQueue } from "../lib/queue";
import { storageService } from "../services/storageService";
import { tenantService } from "../services/tenantService";
import { userService } from "../services/userService";
import { cleanupUsersAndOrgs } from "./testUtils";

const userId = `memory-test-user-${crypto.randomUUID()}`;
let orgId: string;
let authHeaders: Record<string, string>;
let enqueueChunking: Mock<typeof chunkingQueue.add>;
const spies: { mockRestore: () => void }[] = [];

// biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
type Json = any;

function postText(body: unknown, contentType = "application/json") {
  return app.request("/v1/memories", {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": contentType },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function upload(files: File[], fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const file of files) form.append("file", file);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return app.request("/v1/memories/upload", {
    method: "POST",
    headers: authHeaders,
    body: form,
  });
}

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  const json = (await res.json()) as Json;
  expect(json.success).toBe(false);
  expect(json.error.code).toBe(code);
  return json.error;
}

async function getIngestion(id: string) {
  const [row] = await db
    .select()
    .from(schema.ingestions)
    .where(eq(schema.ingestions.id, id));
  return row;
}

async function ingestionsOf(customId: string) {
  const rows = await db
    .select({ ingestion: schema.ingestions })
    .from(schema.ingestions)
    .innerJoin(
      schema.sources,
      eq(schema.ingestions.sourceId, schema.sources.id),
    )
    .where(eq(schema.sources.customId, customId))
    .orderBy(schema.ingestions.createdAt);
  return rows.map((r) => r.ingestion);
}

beforeAll(async () => {
  await userService.findOrProvisionUser({
    id: userId,
    email: `${userId}@whimsync.test`,
    name: "Ingress Test User",
  });
  orgId = (await tenantService.getUserOrgs(userId))[0].id;
  authHeaders = { "x-test-clerk-user-id": userId, "x-tenant-id": orgId };
});

beforeEach(() => {
  // biome-ignore lint/suspicious/noExplicitAny: queue stubs return no job
  const noJob = undefined as any;
  enqueueChunking = spyOn(chunkingQueue, "add").mockResolvedValue(noJob);
  spies.push(
    enqueueChunking,
    spyOn(documentParsingQueue, "add").mockResolvedValue(noJob),
    spyOn(storageService, "uploadFile").mockImplementation(
      async (_buffer, _name, scope) => `uploads/${scope.ingestionId}/raw`,
    ),
    spyOn(storageService, "deleteObjects").mockResolvedValue(undefined),
    spyOn(console, "error").mockImplementation(() => {}),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

afterAll(() => cleanupUsersAndOrgs([userId]));

describe("error envelope", () => {
  test("malformed JSON is a 400", async () => {
    await expectError(await postText("{bad"), 400, "VALIDATION_ERROR");
  });

  test("an oversized upload is a 413", async () => {
    const res = await app.request("/v1/memories/upload", {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "multipart/form-data; boundary=x",
        "Content-Length": String(200 * 1024 * 1024),
      },
      body: "x",
    });
    await expectError(res, 413, "PAYLOAD_TOO_LARGE");
  });

  test("an unknown route is a 404 in the envelope", async () => {
    await expectError(await app.request("/v1/nope"), 404, "NOT_FOUND");
  });

  test("an unknown org has a readable message", async () => {
    const res = await app.request(`/v1/orgs/${crypto.randomUUID()}`, {
      headers: authHeaders,
    });
    const error = await expectError(res, 404, "NOT_FOUND");
    expect(error.message).toBe("Organization not found");
  });
});

describe("mock authentication", () => {
  const originalEnv = process.env.NODE_ENV;
  const setEnv = (value: string | undefined) => {
    if (value === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = value;
  };
  afterEach(() => setEnv(originalEnv));

  test("header identities are refused unless NODE_ENV is test or development", async () => {
    for (const env of [undefined, "production"]) {
      setEnv(env);
      const res = await app.request("/v1/users/me", { headers: authHeaders });
      expect(res.status).not.toBe(200);
    }
    setEnv("development");
    const res = await app.request("/v1/users/me", { headers: authHeaders });
    expect(res.status).toBe(200);
  });
});

describe("body limits", () => {
  test("a text body over the limit is a 413", async () => {
    const res = await postText({ text: "a".repeat(2 * 1024 * 1024) });
    await expectError(res, 413, "PAYLOAD_TOO_LARGE");
  });

  test("the longest text passes even when fully escaped", async () => {
    const escaped = "\\u00e9".repeat(50_000);
    const res = await postText(`{"text":"${escaped}"}`);
    expect(res.status).toBe(202);
  });

  test("the largest documented upload passes, and Bun lets it through", async () => {
    const bytes = new Uint8Array(MAX_FILE_SIZE_BYTES).fill(97);
    const files = Array.from({ length: MAX_FILES_PER_REQUEST }, (_, i) => {
      const content = bytes.slice();
      content[0] = 98 + i; // distinct hashes
      return new File([content], `file-${i}.txt`);
    });
    const form = new FormData();
    for (const file of files) form.append("file", file);
    const request = new Request("http://test/v1/memories/upload", {
      method: "POST",
      headers: authHeaders,
      body: form,
    });
    const body = await request.arrayBuffer();
    expect(body.byteLength).toBeLessThan(server.maxRequestBodySize);

    const res = await app.request("/v1/memories/upload", {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": request.headers.get("content-type") ?? "",
        "content-length": String(body.byteLength),
      },
      body,
    });
    expect(res.status).toBe(202);
  }, 30_000);

  test("an upload over the limit is a 413", async () => {
    const res = await app.request("/v1/memories/upload", {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(200 * 1024 * 1024),
      },
      body: "x",
    });
    await expectError(res, 413, "PAYLOAD_TOO_LARGE");
  });
});

describe("upload validation", () => {
  const rejected: [string, File[]][] = [
    ["an empty file", [new File([], "empty.txt")]],
    ["a blocked extension", [new File(["MZ"], "setup.EXE")]],
    ["text posing as a PDF", [new File(["just text"], "fake.pdf")]],
    ["a PDF posing as a DOCX", [new File(["%PDF-1.4\n%%EOF"], "fake.docx")]],
    ["binary posing as text", [new File([new Uint8Array([0, 1])], "a.txt")]],
    [
      "too many files",
      Array.from(
        { length: MAX_FILES_PER_REQUEST + 1 },
        (_, i) => new File([`${i}`], `${i}.txt`),
      ),
    ],
    [
      "a file over the size limit",
      [new File([new Uint8Array(MAX_FILE_SIZE_BYTES + 1).fill(97)], "big.txt")],
    ],
    ["no file", []],
  ];

  for (const [name, files] of rejected) {
    test(`rejects ${name} without storing it`, async () => {
      await expectError(await upload(files), 400, "VALIDATION_ERROR");
      expect(storageService.uploadFile).not.toHaveBeenCalled();
      expect(enqueueChunking).not.toHaveBeenCalled();
    });
  }
});

describe("NUL characters", () => {
  test("are a 400 in every stored field", async () => {
    for (const body of [
      { text: "a\0b" },
      { text: "ok", title: "a\0b" },
      { text: "ok", customId: "a\0b" },
      { text: "ok", metadata: { key: "\0" } },
      { text: "ok", metadata: { "\0": 1 } },
      { text: "ok", metadata: { nested: [{ deep: "a\0" }] } },
    ]) {
      await expectError(await postText(body), 400, "VALIDATION_ERROR");
    }
    const res = await upload([new File(["x"], "x.txt")], {
      metadata: JSON.stringify({ key: "\0" }),
    });
    await expectError(res, 400, "VALIDATION_ERROR");
  });

  test("an organization name is trimmed, required and bounded", async () => {
    const createOrg = (name: string) =>
      app.request("/v1/orgs", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
    for (const name of ["a\0b", "   ", "x".repeat(256)]) {
      await expectError(await createOrg(name), 400, "VALIDATION_ERROR");
    }
    const res = await createOrg("  Acme  ");
    expect(res.status).toBe(201);
    expect(((await res.json()) as Json).name).toBe("Acme");
  });

  test("an escaped backslash sequence is ordinary text", async () => {
    const res = await postText({ text: "ok", metadata: { key: "\\u0000" } });
    expect(res.status).toBe(202);
  });
});

describe("workspace selection", () => {
  test("only application/json is accepted, and its workspace is used", async () => {
    const [workspace] = await db
      .insert(schema.workspaces)
      .values({ orgId, slug: "research", name: "Research" })
      .returning();
    const body = { text: "Scoped memory.", workspace: "research" };

    const res = await postText(body, "application/json; charset=utf-8");
    expect(res.status).toBe(202);
    const { data } = (await res.json()) as Json;
    const row = await getIngestion(data.ingestionId);
    expect(row.workspaceId).toBe(workspace.id);

    const other = await postText(body, "application/vnd.api+json");
    await expectError(other, 415, "UNSUPPORTED_MEDIA_TYPE");
  });
});

describe("enqueue failures", () => {
  const redisDown = new Error("redis down");

  test("inline text is a 503 and its ingestion is failed", async () => {
    const customId = crypto.randomUUID();
    enqueueChunking.mockRejectedValueOnce(redisDown);

    const res = await postText({ text: "Hello.", customId });

    const error = await expectError(res, 503, "SERVICE_UNAVAILABLE");
    expect(error.message).not.toContain("redis");
    const [ingestion] = await ingestionsOf(customId);
    expect(ingestion.status).toBe("failed");
    expect(ingestion.errorMessage).toBeTruthy();
    expect(ingestion.completedAt).not.toBeNull();
  });

  test("uploading the same bytes again starts a new ingestion", async () => {
    const customId = crypto.randomUUID();
    const file = () => new File([`# ${customId}`], "notes.md");
    enqueueChunking.mockRejectedValueOnce(redisDown);
    await expectError(
      await upload([file()], { customId }),
      503,
      "SERVICE_UNAVAILABLE",
    );
    enqueueChunking.mockClear();

    const res = await upload([file()], { customId });

    expect(res.status).toBe(202);
    const { data } = (await res.json()) as Json;
    expect(data.results[0].status).toBe("processing");
    expect(enqueueChunking).toHaveBeenCalledTimes(1);
    expect((await ingestionsOf(customId)).map((i) => i.status)).toEqual([
      "failed",
      "queued",
    ]);
  });

  test("a multi-file upload reports which file failed", async () => {
    enqueueChunking
      // biome-ignore lint/suspicious/noExplicitAny: queue stubs return no job
      .mockResolvedValueOnce(undefined as any)
      .mockRejectedValueOnce(redisDown);
    const files = [1, 2, 3].map(
      (i) => new File([`${i} ${crypto.randomUUID()}`], `${i}.md`),
    );

    const res = await upload(files);

    expect(res.status).toBe(202);
    const { results } = ((await res.json()) as Json).data;
    expect(results.map((r: Json) => r.status)).toEqual([
      "processing",
      "failed",
      "processing",
    ]);
    expect((await getIngestion(results[1].ingestionId)).status).toBe("failed");
  });
});

describe("first sign-in", () => {
  test("parallel requests provision the user exactly once", async () => {
    // Which unique index conflicts first varies, so try several users
    const newUserIds = Array.from(
      { length: 20 },
      () => `memory-test-user-${crypto.randomUUID()}`,
    );
    // Open the pool's connections first: on a cold pool the requests would be
    // spread out by connection setup and never overlap
    await Promise.all(
      Array.from({ length: 10 }, () => db.select().from(schema.users).limit(1)),
    );
    try {
      for (const newUserId of newUserIds) {
        const statuses = await Promise.all(
          Array.from({ length: 10 }, async () => {
            const res = await app.request("/v1/users/me", {
              headers: { "x-test-clerk-user-id": newUserId },
            });
            return res.status;
          }),
        );
        expect(statuses).toEqual(Array(10).fill(200));
        const orgs = await tenantService.getUserOrgs(newUserId);
        expect(orgs).toHaveLength(1);
        expect(await tenantService.resolveWorkspace(orgs[0].id)).not.toBeNull();
      }
    } finally {
      await cleanupUsersAndOrgs(newUserIds);
    }
  });

  test("an email that belongs to another user is still a 409", async () => {
    const res = await app.request("/v1/users/me", {
      headers: {
        "x-test-clerk-user-id": `memory-test-user-${crypto.randomUUID()}`,
        "x-test-clerk-email": `${userId}@whimsync.test`,
      },
    });
    await expectError(res, 409, "CONFLICT");
  });
});
