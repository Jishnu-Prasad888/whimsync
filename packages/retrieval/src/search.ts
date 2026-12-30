import { chunkBm25Ids, chunkVectorHits } from "./chunkSearch";
import { bm25CandidateIds, claimVectorHits } from "./claimSearch";
import { generateTextEmbedding } from "./embeddingService";
import type { SearchFilters } from "./filters";
import { reciprocalRankScores, searchQueryText } from "./ranking";
import { loadChunks, loadClaims, type SearchResult } from "./results";
import type { VectorHit } from "./vectorScan";

/** Rows each of the four searches returns before fusion. */
const CANDIDATES_PER_SEARCH = 50;
const RRF_K = 60;
const EMBEDDING_TIMEOUT_MS = 5000;

/** Neither an embedding nor any keyword is available to search with. */
export class SearchUnavailableError extends Error {}

/** Ranked ids of the four searches. Vector lists are empty when degraded. */
export interface SearchCandidates {
  claimVector: VectorHit[];
  chunkVector: VectorHit[];
  claimBm25: string[];
  chunkBm25: string[];
}

export interface SearchParams {
  workspaceId: string;
  query: string;
  limit: number;
  filters?: SearchFilters;
  /**
   * Drops rows less similar than this, keyword matches included. Unset until
   * whimsync-evals gives a value. Rows without a similarity are kept: all of
   * them when degraded, otherwise keyword matches that have no embedding yet.
   */
  minSimilarity?: number;
}

export interface SearchResponse {
  results: SearchResult[];
  /** The query could not be embedded, so only keywords were searched. */
  degraded: boolean;
}

export type EmbedQuery = (query: string) => Promise<number[]>;

const embedWithTimeout: EmbedQuery = (query) =>
  generateTextEmbedding(query, {
    abortSignal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
  });

// Claims and chunks are ranked together, so ids carry their type
const claimKey = (id: string) => `claim:${id}`;
const chunkKey = (id: string) => `chunk:${id}`;

/**
 * Fuses the four searches into one score per row (`claim:<id>`, `chunk:<id>`).
 * The vector lists are first joined by distance, which is comparable because
 * both use one embedding model. Fused separately they would only alternate: a
 * claim and a chunk never share an id, however relevant each one is.
 */
export function fuseCandidates(
  candidates: SearchCandidates,
): Map<string, number> {
  const vector = [
    ...candidates.claimVector.map((h) => ({ ...h, id: claimKey(h.id) })),
    ...candidates.chunkVector.map((h) => ({ ...h, id: chunkKey(h.id) })),
  ]
    .sort((a, b) => a.distance - b.distance)
    .map((h) => h.id);
  return reciprocalRankScores(
    [
      vector,
      candidates.claimBm25.map(claimKey),
      candidates.chunkBm25.map(chunkKey),
    ],
    RRF_K,
  );
}

/**
 * Loads scored rows, best first. Equal scores are ordered by similarity, then
 * claims before chunks. When degraded there is no similarity, and the claim and
 * chunk at the same BM25 rank always tie.
 */
export async function loadRanked(
  scores: Map<string, number>,
  params: Omit<SearchParams, "query" | "filters"> & {
    queryEmbedding: number[] | null;
  },
): Promise<SearchResult[]> {
  const { workspaceId, queryEmbedding, minSimilarity } = params;
  const idsOf = (prefix: string) =>
    [...scores.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  const rows = (
    await Promise.all([
      loadClaims({ workspaceId, queryEmbedding, ids: idsOf("claim:") }),
      loadChunks({ workspaceId, queryEmbedding, ids: idsOf("chunk:") }),
    ])
  ).flat();

  return rows
    .filter(
      (row) =>
        minSimilarity === undefined ||
        row.similarity === null ||
        row.similarity >= minSimilarity,
    )
    .map((row) => ({
      ...row,
      score: scores.get(`${row.type}:${row.id}`) as number,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.similarity ?? 0) - (a.similarity ?? 0) ||
        Number(a.type === "chunk") - Number(b.type === "chunk") ||
        // Keeps the order stable between identical requests
        a.id.localeCompare(b.id),
    )
    .slice(0, params.limit);
}

/** Runs the four searches. Without an embedding only the BM25 ones run. */
export async function findCandidates(params: {
  workspaceId: string;
  bm25Query: string;
  queryEmbedding: Promise<number[] | null>;
  filters?: SearchFilters;
}): Promise<SearchCandidates> {
  const { workspaceId, bm25Query, filters } = params;
  const scope = { workspaceId, filters, limit: CANDIDATES_PER_SEARCH };
  const vectorSearch = async (
    search: typeof claimVectorHits,
  ): Promise<VectorHit[]> => {
    const queryEmbedding = await params.queryEmbedding;
    return queryEmbedding ? search({ ...scope, queryEmbedding }) : [];
  };
  const [claimVector, chunkVector, claimBm25, chunkBm25] = await Promise.all([
    vectorSearch(claimVectorHits),
    vectorSearch(chunkVectorHits),
    bm25CandidateIds({ ...scope, bm25Query, queryText: "" }),
    chunkBm25Ids({ ...scope, bm25Query }),
  ]);
  return { claimVector, chunkVector, claimBm25, chunkBm25 };
}

/**
 * Hybrid search over a workspace's memory claims and chunks. When the query
 * cannot be embedded it falls back to BM25 alone (`degraded`), and throws
 * `SearchUnavailableError` if there are no keywords either.
 */
export async function searchMemories(
  params: SearchParams,
  embedQuery: EmbedQuery = embedWithTimeout,
): Promise<SearchResponse> {
  const { workspaceId, filters, limit, minSimilarity } = params;
  const bm25Query = searchQueryText(params.query);
  // Not awaited yet: the BM25 searches run while the query is embedded
  const embedding = embedQuery(params.query).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[Search] Query embedding failed: ${reason}`);
    return null;
  });

  const candidates = await findCandidates({
    workspaceId,
    bm25Query,
    filters,
    queryEmbedding: embedding,
  });
  const queryEmbedding = await embedding;
  if (!queryEmbedding && !bm25Query) {
    throw new SearchUnavailableError("The query could not be embedded");
  }

  const results = await loadRanked(fuseCandidates(candidates), {
    workspaceId,
    limit,
    minSimilarity,
    queryEmbedding,
  });
  return { results, degraded: queryEmbedding === null };
}
