import { db, inArray, or, schema } from "@whimsync/db";

/** Root under which every ingestion stores its artifacts. */
export const UPLOADS_ROOT = "uploads/";

// uploads/{orgId}/{workspaceId}/{ingestionId}/{artifact}
const INGESTION_KEY =
  /^uploads\/[^/]+\/[^/]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/.+$/i;

/** The object storage operations the sweep needs. */
export interface SweepStorage {
  listObjects(
    prefix: string,
  ): AsyncIterable<{ key: string; lastModified: Date }>;
  deleteObjects(keys: string[]): Promise<void>;
}

export interface SweepOptions {
  storage: SweepStorage;
  // Objects younger than this are never deleted (in-flight uploads and parses)
  graceMs: number;
  now?: Date;
  // Ingestion prefixes checked against Postgres per query
  batchSize?: number;
}

export interface SweepResult {
  scannedObjects: number;
  orphanedIngestions: number;
  deletedObjects: number;
  // Orphaned objects kept because another ingestion references them
  keptReferenced: number;
  // Orphaned objects kept because they are younger than the grace period
  keptRecent: number;
  // Keys under uploads/ that do not follow the ingestion layout (left alone)
  skippedUnrecognized: number;
}

type ObjectInfo = { key: string; lastModified: Date };

/**
 * Deletes storage artifacts whose ingestion row no longer exists.
 *
 * Request-time cleanup (`releaseIngestionArtifacts` in apps/api) handles the
 * common case. This sweep catches what it cannot:
 * - a parser still running for an ingestion that `replace` deleted writes its
 *   artifacts after the request-time cleanup ran;
 * - best-effort deletes that failed (storage outage, crashed process);
 * - uploads whose request died between the upload and the row insert.
 *
 * An object is deleted only when (1) its ingestion row is gone, (2) it is
 * older than `graceMs` (uploads happen before their row is committed), and
 * (3) no remaining ingestion references it (the parse cache shares keys).
 */
export async function sweepOrphanedArtifacts(
  options: SweepOptions,
): Promise<SweepResult> {
  const { storage, graceMs, batchSize = 200 } = options;
  const cutoff = (options.now ?? new Date()).getTime() - graceMs;
  const result: SweepResult = {
    scannedObjects: 0,
    orphanedIngestions: 0,
    deletedObjects: 0,
    keptReferenced: 0,
    keptRecent: 0,
    skippedUnrecognized: 0,
  };

  let batch = new Map<string, ObjectInfo[]>();
  for await (const object of storage.listObjects(UPLOADS_ROOT)) {
    result.scannedObjects++;
    const ingestionId = INGESTION_KEY.exec(object.key)?.[1]?.toLowerCase();
    if (!ingestionId) {
      result.skippedUnrecognized++;
      continue;
    }
    // Listings are in key order, so an ingestion's objects are contiguous:
    // flush only when a new ingestion starts, keeping each one in one batch
    if (batch.size >= batchSize && !batch.has(ingestionId)) {
      await sweepBatch(batch, cutoff, storage, result);
      batch = new Map();
    }
    const objects = batch.get(ingestionId) ?? [];
    objects.push(object);
    batch.set(ingestionId, objects);
  }
  if (batch.size > 0) {
    await sweepBatch(batch, cutoff, storage, result);
  }

  return result;
}

async function sweepBatch(
  batch: Map<string, ObjectInfo[]>,
  cutoff: number,
  storage: SweepStorage,
  result: SweepResult,
): Promise<void> {
  const live = await db
    .select({ id: schema.ingestions.id })
    .from(schema.ingestions)
    .where(inArray(schema.ingestions.id, [...batch.keys()]));
  const liveIds = new Set(live.map((row) => row.id));

  const candidates: string[] = [];
  for (const [ingestionId, objects] of batch) {
    if (liveIds.has(ingestionId)) {
      continue;
    }
    result.orphanedIngestions++;
    for (const object of objects) {
      if (object.lastModified.getTime() > cutoff) {
        result.keptRecent++;
      } else {
        candidates.push(object.key);
      }
    }
  }
  if (candidates.length === 0) {
    return;
  }

  const references = await db
    .select({
      raw: schema.ingestions.rawStorageKey,
      converted: schema.ingestions.convertedPdfStorageKey,
      markdown: schema.ingestions.markdownStorageKey,
    })
    .from(schema.ingestions)
    .where(
      or(
        inArray(schema.ingestions.rawStorageKey, candidates),
        inArray(schema.ingestions.convertedPdfStorageKey, candidates),
        inArray(schema.ingestions.markdownStorageKey, candidates),
      ),
    );
  const referenced = new Set(
    references.flatMap((r) => [r.raw, r.converted, r.markdown]),
  );

  const toDelete = candidates.filter((key) => !referenced.has(key));
  result.keptReferenced += candidates.length - toDelete.length;
  await storage.deleteObjects(toDelete);
  result.deletedObjects += toDelete.length;
}
