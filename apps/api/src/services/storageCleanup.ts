import { db, schema } from "@whimsync/db";
import { inArray, or } from "drizzle-orm";
import { StorageService, storageService } from "./storageService";

/** An ingestion row that was deleted and whose artifacts may be released. */
export interface ReleasedIngestion {
  id: string;
  orgId: string;
  workspaceId: string;
}

/**
 * Deletes the object storage artifacts of deleted ingestions, keeping any key
 * that a remaining ingestion still references (the workspace parse cache
 * shares raw files and parsed Markdown between ingestions).
 *
 * Call only after the transaction that deleted the rows has committed.
 * Ingestions that reuse a cached artifact lock its row (`FOR KEY SHARE`), so a
 * concurrent cache hit either commits its reference before the delete or does
 * not see the deleted row at all. Best effort: failures are logged, never
 * thrown, because the database is already consistent.
 */
export async function releaseIngestionArtifacts(
  released: ReleasedIngestion[],
): Promise<void> {
  if (released.length === 0) {
    return;
  }

  try {
    const candidates = (
      await Promise.all(
        released.map((ingestion) =>
          storageService.listKeys(
            StorageService.ingestionPrefix({
              orgId: ingestion.orgId,
              workspaceId: ingestion.workspaceId,
              ingestionId: ingestion.id,
            }),
          ),
        ),
      )
    ).flat();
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
    const stillUsed = new Set(
      references.flatMap((r) => [r.raw, r.converted, r.markdown]),
    );

    await storageService.deleteObjects(
      candidates.filter((key) => !stillUsed.has(key)),
    );
  } catch (err) {
    console.error(
      `[StorageCleanup] Failed to release artifacts of ${released.length} ingestion(s):`,
      err,
    );
  }
}

/** Best-effort removal of objects uploaded for a request that did not commit. */
export async function discardUploads(keys: string[]): Promise<void> {
  try {
    await storageService.deleteObjects(keys);
  } catch (err) {
    console.error(`[StorageCleanup] Failed to discard uploads ${keys}:`, err);
  }
}
