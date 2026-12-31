import {
  and,
  db,
  eq,
  inArray,
  isNull,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import { retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import type { ListConflictsSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";
import { memoryColumns, quotesOf } from "./memoryReadService";

const claims = schema.memoryClaims;
const edges = schema.memoryRelationships;

type ListQuery = Omit<z.infer<typeof ListConflictsSchema>, "workspace">;

/** Current memories of the workspace that also match `condition`. */
const currentClaims = (workspaceId: string, condition?: SQL) =>
  db
    .select({ id: claims.id })
    .from(claims)
    .where(and(retrievableClaims(workspaceId), condition));

/**
 * The worker can record a pair in both directions. Only the edge found first
 * stands for the conflict, so its id and time do not change.
 */
const foundFirst = sql`NOT EXISTS (
  SELECT 1 FROM ${edges} AS r
  WHERE r.source_claim_id = ${edges.targetClaimId}
    AND r.target_claim_id = ${edges.sourceClaimId}
    AND r.relation = 'CONTRADICTS'
    AND r.tx_expired_at IS NULL
    AND (r.tx_created_at, r.id) < (${edges.txCreatedAt}, ${edges.id}))`;

/** Memories by id, each with its quotes. */
async function memoriesWithQuotes(workspaceId: string, ids: string[]) {
  if (ids.length === 0) return new Map();
  const [memories, quotes] = await Promise.all([
    db
      .select(memoryColumns)
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(and(eq(claims.workspaceId, workspaceId), inArray(claims.id, ids))),
    quotesOf(workspaceId, ids),
  ]);
  return new Map(
    memories.map((memory) => [
      memory.id,
      {
        ...memory,
        evidence: quotes
          .filter((quote) => quote.claimId === memory.id)
          .map(({ claimId: _, ...quote }) => quote),
      },
    ]),
  );
}

export class ConflictService {
  /** Open conflicts between two current memories, newest first. */
  async list(scope: WorkspaceScope, query: ListQuery) {
    const { workspaceId } = scope;
    const fromSource = query.sourceId
      ? currentClaims(workspaceId, eq(claims.sourceId, query.sourceId))
      : undefined;
    const rows = await db
      .select({
        id: edges.id,
        reason: edges.reason,
        foundAt: edges.txCreatedAt,
        memoryIds: sql<
          [string, string]
        >`jsonb_build_array(${edges.targetClaimId}, ${edges.sourceClaimId})`,
        cursorAt: cursorTime(edges.txCreatedAt),
      })
      .from(edges)
      .where(
        and(
          // `org_id` leads the (scope, relation) index
          eq(edges.orgId, scope.orgId),
          eq(edges.workspaceId, workspaceId),
          eq(edges.relation, "CONTRADICTS"),
          isNull(edges.txExpiredAt),
          inArray(edges.sourceClaimId, currentClaims(workspaceId)),
          inArray(edges.targetClaimId, currentClaims(workspaceId)),
          fromSource &&
            or(
              inArray(edges.sourceClaimId, fromSource),
              inArray(edges.targetClaimId, fromSource),
            ),
          foundFirst,
          afterCursor(edges.txCreatedAt, edges.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(edges.txCreatedAt, edges.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    const memories = await memoriesWithQuotes(workspaceId, [
      ...new Set(items.flatMap((item) => item.memoryIds)),
    ]);
    return {
      conflicts: items.flatMap(({ memoryIds, ...conflict }) => {
        const pair = memoryIds.flatMap((id) => memories.get(id) ?? []);
        // A memory deleted since the first query took the conflict with it
        return pair.length === 2 ? [{ ...conflict, memories: pair }] : [];
      }),
      nextCursor,
    };
  }
}

export const conflictService = new ConflictService();
