import {
  and,
  asc,
  db,
  eq,
  lte,
  ne,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import { metadataConditions, retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { NotFoundError } from "../lib/errors";
import type { ListMemoriesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

const claims = schema.memoryClaims;

type ListQuery = Omit<z.infer<typeof ListMemoriesSchema>, "workspace">;
type VisibleStatus = ListQuery["status"];

/** Active claims past `forget_after`, which the expiry job has not reached. */
const dueForExpiry = and(
  eq(claims.status, "active"),
  lte(claims.forgetAfter, sql`now()`),
);

const memoryColumns = {
  id: claims.id,
  sourceId: claims.sourceId,
  sourceTitle: schema.sources.title,
  content: claims.content,
  kind: claims.kind,
  status: sql<VisibleStatus>`CASE WHEN ${dueForExpiry} THEN 'expired' ELSE ${claims.status}::text END`,
  retractionReason: claims.retractionReason,
  confidence: claims.confidence,
  categories: claims.categories,
  metadata: claims.metadata,
  occurredAt: claims.occurredAt,
  forgetAfter: claims.forgetAfter,
  recordedAt: claims.recordedAt,
  updatedAt: claims.updatedAt,
};

/** Claims of the workspace that may be shown, whatever became of them. */
const visibleClaim = (scope: WorkspaceScope, id: string) =>
  and(
    eq(claims.id, id),
    eq(claims.workspaceId, scope.workspaceId),
    ne(claims.status, "pending_review"),
  );

function statusCondition(
  workspaceId: string,
  status: VisibleStatus,
): SQL | undefined {
  if (status === "active") return retrievableClaims(workspaceId);
  if (status === "expired") {
    return or(eq(claims.status, "expired"), dueForExpiry);
  }
  return eq(claims.status, status);
}

export class MemoryReadService {
  async getById(scope: WorkspaceScope, id: string) {
    const [memory] = await db
      .select(memoryColumns)
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(visibleClaim(scope, id));
    if (!memory) throw new NotFoundError("Memory");
    return memory;
  }

  async list(scope: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({ ...memoryColumns, cursorAt: cursorTime(claims.recordedAt) })
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(
        and(
          // `org_id` leads the (scope, status, recorded_at) index
          eq(claims.orgId, scope.orgId),
          eq(claims.workspaceId, scope.workspaceId),
          statusCondition(scope.workspaceId, query.status),
          query.kind ? eq(claims.kind, query.kind) : undefined,
          query.sourceId ? eq(claims.sourceId, query.sourceId) : undefined,
          ...metadataConditions(claims.metadata, query.metadata),
          afterCursor(claims.recordedAt, claims.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(claims.recordedAt, claims.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    return { memories: items, nextCursor };
  }

  /** Verbatim quotes only: a memory without any has an empty list. */
  async getEvidence(scope: WorkspaceScope, id: string) {
    const [memory] = await db
      .select({ id: claims.id })
      .from(claims)
      .where(visibleClaim(scope, id));
    if (!memory) throw new NotFoundError("Memory");

    const { evidence, chunks, sources } = schema;
    return db
      .select({
        id: evidence.id,
        excerpt: evidence.excerpt,
        chunkId: evidence.chunkId,
        startOffset: evidence.startOffset,
        endOffset: evidence.endOffset,
        bboxes: evidence.bboxes,
        confidence: evidence.confidence,
        // The chunk's source: a replacement keeps quotes from the memory it
        // replaced, which may belong to another source
        sourceId: chunks.sourceId,
        sourceTitle: sources.title,
      })
      .from(evidence)
      .innerJoin(chunks, eq(chunks.id, evidence.chunkId))
      .innerJoin(sources, eq(sources.id, chunks.sourceId))
      .where(
        and(
          eq(evidence.claimId, id),
          eq(chunks.workspaceId, scope.workspaceId),
        ),
      )
      .orderBy(
        asc(chunks.sourceId),
        asc(chunks.chunkIndex),
        asc(evidence.startOffset),
        asc(evidence.id),
      );
  }
}

export const memoryReadService = new MemoryReadService();
