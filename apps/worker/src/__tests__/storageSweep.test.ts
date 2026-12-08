import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, schema } from "@whimsync/db";
import {
  type SweepStorage,
  sweepOrphanedArtifacts,
} from "../storage/storageSweep";
import {
  cleanupWorkerScopes,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date("2026-12-08T12:00:00Z");
const OLD = new Date(NOW.getTime() - 3 * HOUR_MS);
const RECENT = new Date(NOW.getTime() - 5 * 60 * 1000);

let scope: WorkerTestScope;

/** In-memory object store listing keys in order, like S3/MinIO. */
function fakeStorage(objects: Record<string, Date>) {
  const store = new Map(Object.entries(objects));
  const storage: SweepStorage = {
    async *listObjects(prefix) {
      for (const key of [...store.keys()].sort()) {
        if (key.startsWith(prefix)) {
          yield { key, lastModified: store.get(key) as Date };
        }
      }
    },
    async deleteObjects(keys) {
      for (const key of keys) store.delete(key);
    },
  };
  return { storage, store };
}

function prefix(ingestionId: string) {
  return `uploads/${scope.orgId}/${scope.workspaceId}/${ingestionId}`;
}

async function seedIngestion(rawStorageKey: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(schema.ingestions).values({
    id,
    orgId: scope.orgId,
    workspaceId: scope.workspaceId,
    sourceId: scope.sourceId,
    sourceType: "text_file",
    rawStorageKey: rawStorageKey.replace("{id}", id),
  });
  return id;
}

describe("sweepOrphanedArtifacts", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("deletes old artifacts of deleted ingestions and keeps everything else", async () => {
    const liveId = await seedIngestion(
      `uploads/${scope.orgId}/${scope.workspaceId}/{id}/raw.md`,
    );
    const deletedId = crypto.randomUUID();
    const sharedDeletedId = crypto.randomUUID();
    // A live ingestion that reused a deleted ingestion's raw file (parse cache)
    const sharedKey = `${prefix(sharedDeletedId)}/raw.pdf`;
    await seedIngestion(sharedKey);

    const { storage, store } = fakeStorage({
      [`${prefix(liveId)}/raw.md`]: OLD,
      [`${prefix(liveId)}/document.md`]: OLD,
      [`${prefix(deletedId)}/raw.md`]: OLD,
      [`${prefix(deletedId)}/document.md`]: RECENT,
      [sharedKey]: OLD,
      [`${prefix(sharedDeletedId)}/document.md`]: OLD,
      "uploads/legacy-file.txt": OLD,
    });

    const result = await sweepOrphanedArtifacts({
      storage,
      graceMs: HOUR_MS,
      now: NOW,
      batchSize: 1,
    });

    expect([...store.keys()].sort()).toEqual(
      [
        `${prefix(liveId)}/raw.md`,
        `${prefix(liveId)}/document.md`,
        // Written moments ago, e.g. by a parser still finishing
        `${prefix(deletedId)}/document.md`,
        sharedKey,
        "uploads/legacy-file.txt",
      ].sort(),
    );
    expect(result).toEqual({
      scannedObjects: 7,
      orphanedIngestions: 2,
      deletedObjects: 2,
      keptReferenced: 1,
      keptRecent: 1,
      skippedUnrecognized: 1,
    });
  });

  test("the next sweep removes artifacts once they pass the grace period", async () => {
    const deletedId = crypto.randomUUID();
    const { storage, store } = fakeStorage({
      [`${prefix(deletedId)}/document.md`]: RECENT,
    });

    await sweepOrphanedArtifacts({ storage, graceMs: HOUR_MS, now: NOW });
    expect(store.size).toBe(1);

    await sweepOrphanedArtifacts({
      storage,
      graceMs: HOUR_MS,
      now: new Date(NOW.getTime() + 2 * HOUR_MS),
    });
    expect(store.size).toBe(0);
  });
});
