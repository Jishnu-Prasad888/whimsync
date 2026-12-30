import { db, sql } from "@whimsync/db";

/** A row found by vector search, with its cosine distance to the query. */
export interface VectorHit {
  id: string;
  distance: number;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Runs an HNSW query with `hnsw.iterative_scan = 'relaxed_order'`, so workspace
 * and request filters keep scanning past rows they reject. Rows can come back
 * slightly out of distance order.
 */
export function withIterativeScan<T>(
  query: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    // Loads pgvector in this session, which defines the setting
    await tx.execute(sql`SELECT NULL::vector`);
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);
    return query(tx);
  });
}
