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
import { app } from "../index";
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

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  const json = (await res.json()) as Json;
  expect(json.success).toBe(false);
  expect(json.error.code).toBe(code);
  return json.error;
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
