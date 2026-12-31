import { and, db, eq, ne, retireEdges, schema, sql } from "@whimsync/db";
import { ConflictError, NotFoundError } from "../lib/errors";
import type { WorkspaceScope } from "../types";
import { memoryReadService } from "./memoryReadService";

const claims = schema.memoryClaims;

export class MemoryLifecycleService {
  /**
   * Retracts a memory, keeping it, its quotes and its history. Forgetting a
   * retracted memory again changes nothing.
   */
  async forget(scope: WorkspaceScope, id: string, reason?: string) {
    await db.transaction(async (tx) => {
      // Locked, so a consolidation cannot replace it at the same time
      const [claim] = await tx
        .select({
          status: claims.status,
          expired: sql<boolean>`coalesce(${claims.forgetAfter} <= now(), false)`,
        })
        .from(claims)
        .where(
          and(
            eq(claims.id, id),
            eq(claims.workspaceId, scope.workspaceId),
            ne(claims.status, "pending_review"),
          ),
        )
        .for("no key update");
      if (!claim) throw new NotFoundError("Memory");
      if (claim.status === "retracted") return;
      if (claim.status !== "active" || claim.expired) {
        const status = claim.status === "active" ? "expired" : claim.status;
        throw new ConflictError(
          `Only an active memory can be forgotten. This one is ${status}.`,
        );
      }
      await tx
        .update(claims)
        .set({
          status: "retracted",
          retractionReason: reason ?? null,
          updatedAt: sql`now()`,
        })
        .where(eq(claims.id, id));
      await retireEdges(tx, scope.workspaceId, [id]);
    });
    return memoryReadService.getById(scope, id);
  }
}

export const memoryLifecycleService = new MemoryLifecycleService();
