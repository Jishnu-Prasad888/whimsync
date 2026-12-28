import {
  and,
  db,
  eq,
  inArray,
  type SQL,
  type SQLWrapper,
  schema,
  sql,
} from "@whimsync/db";

/** Optional request filters. A row must match all of them. */
export interface SearchFilters {
  sourceId?: string;
  /** Top-level metadata keys and the exact values they must have. */
  metadata?: Record<string, unknown>;
}

/**
 * `@>` lets the GIN index serve the match, but accepts partial objects and
 * arrays, so those values are also compared for equality.
 */
function metadataConditions(
  column: SQLWrapper,
  metadata: SearchFilters["metadata"],
): SQL[] {
  const entries = Object.entries(metadata ?? {});
  if (entries.length === 0) return [];
  return [
    sql`${column} @> ${JSON.stringify(metadata)}::jsonb`,
    ...entries
      .filter(([, value]) => value !== null && typeof value === "object")
      .map(
        ([key, value]) =>
          sql`${column} -> ${key}::text = ${JSON.stringify(value)}::jsonb`,
      ),
  ];
}

export function claimFilterConditions(filters: SearchFilters = {}): SQL[] {
  return [
    ...(filters.sourceId
      ? [eq(schema.memoryClaims.sourceId, filters.sourceId)]
      : []),
    ...metadataConditions(schema.memoryClaims.metadata, filters.metadata),
  ];
}

/** Chunks have no metadata of their own: their source's is matched. */
export function chunkFilterConditions(
  workspaceId: string,
  filters: SearchFilters = {},
): SQL[] {
  const metadata = metadataConditions(
    schema.sources.metadata,
    filters.metadata,
  );
  return [
    ...(filters.sourceId ? [eq(schema.chunks.sourceId, filters.sourceId)] : []),
    ...(metadata.length > 0
      ? [
          inArray(
            schema.chunks.sourceId,
            db
              .select({ id: schema.sources.id })
              .from(schema.sources)
              .where(
                and(eq(schema.sources.workspaceId, workspaceId), ...metadata),
              ),
          ),
        ]
      : []),
  ];
}
