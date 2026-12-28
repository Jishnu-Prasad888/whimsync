import { and, db, eq, schema } from "@whimsync/db";
import {
  type SearchParams,
  type SearchResponse,
  SearchUnavailableError,
  searchMemories,
} from "@whimsync/retrieval";
import { NotFoundError, ServiceUnavailableError } from "../lib/errors";

export class MemorySearchService {
  /** Hybrid search over one workspace. 404s when `sourceId` is not in it. */
  async search(params: SearchParams): Promise<SearchResponse> {
    const sourceId = params.filters?.sourceId;
    if (sourceId) {
      const [source] = await db
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.id, sourceId),
            eq(schema.sources.workspaceId, params.workspaceId),
          ),
        );
      if (!source) throw new NotFoundError("Source");
    }

    try {
      return await searchMemories(params);
    } catch (error) {
      if (error instanceof SearchUnavailableError) {
        throw new ServiceUnavailableError("Search is temporarily unavailable");
      }
      throw error;
    }
  }
}

export const memorySearchService = new MemorySearchService();
