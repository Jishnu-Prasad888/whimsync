export { CHUNK_SIZE } from "@whimsync/core";

export interface ChunkItem {
  text: string;
  headingPath?: string | null;
  chunkStartOffset?: number | null;
  chunkEndOffset?: number | null;
  // Set by calculateChunkOffsets when the span is estimated, not matched exactly
  offsetsApproximate?: boolean;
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
  offsetsApproximate: boolean;
  headingPath: string | null;
}
