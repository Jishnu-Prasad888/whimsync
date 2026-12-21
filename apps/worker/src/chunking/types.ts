export { CHUNK_SIZE } from "@whimsync/core";

export interface ChunkItem {
  text: string;
  headingPath?: string | null;
  // Length of the heading path prepended to `text` (Markdown only). Offsets
  // locate the rest of `text`, which is verbatim in the source.
  headingPrefixLength?: number;
  chunkStartOffset?: number | null;
  chunkEndOffset?: number | null;
  // Set by calculateChunkOffsets when the span is estimated, not matched exactly
  offsetsApproximate?: boolean;
}

export interface HeaderSplitSection {
  content: string;
  headingPath: string | null;
  // The headings that make up `headingPath`, outermost first
  headings: string[];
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

/** A chunk after `calculateChunkOffsets`: both offsets are always set. */
export type PositionedChunk = ChunkItem & {
  chunkStartOffset: number;
  chunkEndOffset: number;
  offsetsApproximate: boolean;
};
