/**
 * Scope carried by every pipeline job. All IDs are database UUIDs:
 * `orgId` -> orgs.id, `workspaceId` -> workspaces.id, `sourceId` -> sources.id,
 * `ingestionId` -> ingestions.id.
 */
export interface IngestionJobScope {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  ingestionId: string;
}

export interface DocumentParsingJobData extends IngestionJobScope {
  storageKey: string;
  fileName: string;
  fileExtension: string;
  tier?: "balanced" | "max" | null;
}

export interface ChunkingJobData extends IngestionJobScope {
  sourceType: "text_file" | "inline_text";
  storageKey?: string;
  pdfStorageKey?: string;
  rawTextInline?: string;
  fileName?: string;
  fileExtension?: string;
}

export interface CitationBBoxJobData {
  orgId: string;
  workspaceId: string;
  ingestionId: string;
  pdfStorageKey: string;
}

export interface ChunkExtractionJobData extends IngestionJobScope {
  chunkId: string;
  rawText: string;
  chunkIndex: number;
  chunkStartOffset: number;
  chunkEndOffset: number;
  headingPath?: string | null;
}
