import { and, db, desc, eq, inArray, schema, sql } from "@whimsync/db";
import { metadataConditions, retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { NotFoundError } from "../lib/errors";
import type { ListSourcesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

const { sources, chunks, ingestions, memoryClaims } = schema;

type ListQuery = Omit<z.infer<typeof ListSourcesSchema>, "workspace">;

const sourceColumns = {
  id: sources.id,
  customId: sources.customId,
  title: sources.title,
  metadata: sources.metadata,
  taskType: sources.taskType,
  lastIngestedAt: sources.lastIngestedAt,
  createdAt: sources.createdAt,
  updatedAt: sources.updatedAt,
};

const count = sql<number>`count(*)::int`;

/** Adds counts and the latest ingestion, in one query each for all sources. */
async function withActivity<Row extends { id: string }>(
  workspaceId: string,
  rows: Row[],
) {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [memoryCounts, chunkCounts, latest] = await Promise.all([
    db
      .select({ sourceId: memoryClaims.sourceId, count })
      .from(memoryClaims)
      .where(
        and(
          retrievableClaims(workspaceId),
          inArray(memoryClaims.sourceId, ids),
        ),
      )
      .groupBy(memoryClaims.sourceId),
    db
      .select({ sourceId: chunks.sourceId, count })
      .from(chunks)
      .where(
        and(
          eq(chunks.workspaceId, workspaceId),
          eq(chunks.status, "completed"),
          inArray(chunks.sourceId, ids),
        ),
      )
      .groupBy(chunks.sourceId),
    db
      .selectDistinctOn([ingestions.sourceId], {
        sourceId: ingestions.sourceId,
        id: ingestions.id,
        status: ingestions.status,
        dreamingStatus: ingestions.dreamingStatus,
      })
      .from(ingestions)
      .where(
        and(
          eq(ingestions.workspaceId, workspaceId),
          inArray(ingestions.sourceId, ids),
        ),
      )
      .orderBy(
        ingestions.sourceId,
        desc(ingestions.createdAt),
        desc(ingestions.id),
      ),
  ]);
  const memoriesOf = new Map(memoryCounts.map((r) => [r.sourceId, r.count]));
  const chunksOf = new Map(chunkCounts.map((r) => [r.sourceId, r.count]));
  const latestOf = new Map(
    latest.map(({ sourceId, ...ingestion }) => [sourceId, ingestion]),
  );
  return rows.map((row) => ({
    ...row,
    activeMemoryCount: memoriesOf.get(row.id) ?? 0,
    chunkCount: chunksOf.get(row.id) ?? 0,
    latestIngestion: latestOf.get(row.id) ?? null,
  }));
}

export class SourceService {
  async getById(scope: WorkspaceScope, id: string) {
    const rows = await db
      .select({ ...sourceColumns, summary: sources.summary })
      .from(sources)
      .where(
        and(eq(sources.id, id), eq(sources.workspaceId, scope.workspaceId)),
      );
    const [source] = await withActivity(scope.workspaceId, rows);
    if (!source) throw new NotFoundError("Source");
    return source;
  }

  /** Without `summary`, which can be thousands of characters per source. */
  async list(scope: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({ ...sourceColumns, cursorAt: cursorTime(sources.updatedAt) })
      .from(sources)
      .where(
        and(
          // `org_id` leads the (scope, updated_at) index
          eq(sources.orgId, scope.orgId),
          eq(sources.workspaceId, scope.workspaceId),
          query.customId ? eq(sources.customId, query.customId) : undefined,
          query.taskType ? eq(sources.taskType, query.taskType) : undefined,
          ...metadataConditions(sources.metadata, query.metadata),
          afterCursor(sources.updatedAt, sources.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(sources.updatedAt, sources.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    return {
      sources: await withActivity(scope.workspaceId, items),
      nextCursor,
    };
  }
}

export const sourceService = new SourceService();
