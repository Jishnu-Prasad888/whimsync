import { EXPORT_QUEUE } from "@whimsync/core";
import { db, eq, schema, sql } from "@whimsync/db";
import { ConflictError, ServiceUnavailableError } from "../lib/errors";
import { exportQueue } from "../lib/queue";
import type { WorkspaceScope } from "../types";

const jobs = schema.exports;

export class ExportService {
  /** Starts an export, unless the workspace has an unfinished one. */
  async create(
    scope: WorkspaceScope & { userId: string },
    includeInactive: boolean,
  ) {
    const { orgId, workspaceId, userId } = scope;
    const [row] = await db
      .insert(jobs)
      .values({ orgId, workspaceId, createdByUserId: userId, includeInactive })
      // The unique index allows one unfinished export per workspace
      .onConflictDoNothing()
      .returning({
        id: jobs.id,
        status: jobs.status,
        createdAt: jobs.createdAt,
      });
    if (!row) {
      throw new ConflictError("An export of this workspace is still running.");
    }
    try {
      await exportQueue.add(EXPORT_QUEUE, { exportId: row.id });
    } catch (err) {
      console.error(`[Exports] Could not queue ${row.id}:`, err);
      await db
        .update(jobs)
        .set({
          status: "failed",
          errorMessage: "The export could not be started. Please try again.",
          completedAt: sql`now()`,
        })
        .where(eq(jobs.id, row.id));
      throw new ServiceUnavailableError(
        "The export could not be started. Please try again.",
      );
    }
    return row;
  }
}

export const exportService = new ExportService();
