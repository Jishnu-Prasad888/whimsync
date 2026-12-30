import { and, db, eq, isNotNull, schema, sql } from "@whimsync/db";
import { chunkFilterConditions, type SearchFilters } from "./filters";
import { type VectorHit, withIterativeScan } from "./vectorScan";

/** Indexed chunks of the workspace. */
export function retrievableChunks(workspaceId: string) {
  return and(
    eq(schema.chunks.workspaceId, workspaceId),
    eq(schema.chunks.status, "completed"),
  );
}

/** Nearest chunks with their cosine distance, served by the partial HNSW index. */
export async function chunkVectorHits(params: {
  workspaceId: string;
  queryEmbedding: number[];
  limit: number;
  filters?: SearchFilters;
}): Promise<VectorHit[]> {
  const query = JSON.stringify(params.queryEmbedding);
  const distance = sql<number>`${schema.chunks.embedding} <=> ${query}::vector`;
  return withIterativeScan((tx) =>
    tx
      .select({ id: schema.chunks.id, distance })
      .from(schema.chunks)
      .where(
        and(
          retrievableChunks(params.workspaceId),
          isNotNull(schema.chunks.embedding),
          ...chunkFilterConditions(params.workspaceId, params.filters),
        ),
      )
      .orderBy(distance)
      .limit(params.limit),
  );
}

/** Chunks ranked by ParadeDB BM25 (`|||`) over their text and heading path. */
export async function chunkBm25Ids(params: {
  workspaceId: string;
  /** Prepared term string (`searchQueryText`). */
  bm25Query: string;
  limit: number;
  filters?: SearchFilters;
}): Promise<string[]> {
  if (!params.bm25Query) return [];
  const rows = await db
    .select({ id: schema.chunks.id })
    .from(schema.chunks)
    .where(
      and(
        retrievableChunks(params.workspaceId),
        sql`(${schema.chunks.rawText} ||| ${params.bm25Query} OR ${schema.chunks.headingPath} ||| ${params.bm25Query})`,
        ...chunkFilterConditions(params.workspaceId, params.filters),
      ),
    )
    .orderBy(sql`pdb.score(${schema.chunks.id}) DESC`)
    .limit(params.limit);
  return rows.map((r) => r.id);
}
