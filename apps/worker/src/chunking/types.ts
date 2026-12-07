export const CHUNK_SIZE = 600;

export interface ChunkItem {
  text: string;
  headingPath?: string | null;
  chunkStartOffset?: number | null;
  chunkEndOffset?: number | null;
}

export interface HeaderSplitSection {
  content: string;
  headingPath: string | null;
}

export interface InsertedChunkRecord {
  id: string;
  orgId: string;
  workspaceId: string;
  sourceId: string;
  ingestionId: string;
  rawText: string;
  chunkIndex: number;
  chunkStartOffset: number;
  chunkEndOffset: number;
  headingPath: string | null;
}
