import { and, asc, db, eq, gt, or, type SQL, schema, sql } from "@whimsync/db";
import type { z } from "zod";
import type { ListEntitiesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

const { entities, entityRelationships, memoryClaims } = schema;

type ListQuery = Omit<z.infer<typeof ListEntitiesSchema>, "workspace">;

const entityColumns = {
  id: entities.id,
  name: entities.canonicalName,
  type: entities.type,
  aliases: entities.aliases,
  firstSeenAt: entities.firstSeenAt,
  lastSeenAt: entities.lastSeenAt,
};

/**
 * Current memories with an open relationship that names the entity. Written
 * with aliases: Drizzle drops table names from columns in a selected
 * expression. The conditions on `c` are those of `retrievableClaims`.
 */
const memoriesNaming = (workspaceId: string, entityId: SQL) => {
  const by = (column: "subject_entity_id" | "object_entity_id") => sql`
    SELECT r.source_claim_id FROM ${entityRelationships} r
    JOIN ${memoryClaims} c ON c.id = r.source_claim_id
    WHERE r.workspace_id = ${workspaceId} AND r.${sql.identifier(column)} = ${entityId}
      AND r.tx_expired_at IS NULL AND c.status = 'active'
      AND (c.forget_after IS NULL OR c.forget_after > now())`;
  return sql`${by("subject_entity_id")} UNION ${by("object_entity_id")}`;
};

const listedEntity = sql.raw('"entities"."id"');
const memoryCount = (workspaceId: string) =>
  sql<number>`(SELECT count(*)::int FROM (${memoriesNaming(workspaceId, listedEntity)}) named)`;

/** Matches part of the name or of an alias, ignoring case. */
function nameContains(name: string): SQL | undefined {
  const pattern = `%${schema.normalizeEntityName(name).replace(/[\\%_]/g, "\\$&")}%`;
  return or(
    sql`${entities.normalizedName} LIKE ${pattern}`,
    sql`EXISTS (SELECT 1 FROM unnest(${entities.aliases}) AS alias WHERE lower(alias) LIKE ${pattern})`,
  );
}

export class EntityService {
  /**
   * Entities named by a current memory, by name. Rows outlive their memories,
   * so the others are left out.
   */
  async list({ workspaceId }: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({
        ...entityColumns,
        memoryCount: memoryCount(workspaceId),
        normalizedName: entities.normalizedName,
      })
      .from(entities)
      .where(
        and(
          eq(entities.workspaceId, workspaceId),
          query.type ? eq(entities.type, query.type) : undefined,
          query.name ? nameContains(query.name) : undefined,
          // Unique within the workspace, and never changed
          query.cursor ? gt(entities.normalizedName, query.cursor) : undefined,
          sql`EXISTS (${memoriesNaming(workspaceId, listedEntity)})`,
        ),
      )
      .orderBy(asc(entities.normalizedName))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      entities: page.map(({ normalizedName: _, ...entity }) => entity),
      nextCursor:
        last && rows.length > query.limit
          ? Buffer.from(last.normalizedName).toString("base64url")
          : null,
    };
  }
}

export const entityService = new EntityService();
