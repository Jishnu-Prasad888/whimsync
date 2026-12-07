import {
  BINARY_EXTENSIONS,
  CHUNK_EXTRACTION_QUEUE,
  CHUNKING_QUEUE,
  type ChunkExtractionJobData,
  type ChunkingJobData,
  DOCUMENT_PARSING_QUEUE,
  type DocumentParsingJobData,
  type IngestionJobScope,
} from "@whimsync/core";
import { type Database, db, schema } from "@whimsync/db";
import { and, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import { FAST_PATH_CHAR_LIMIT } from "../config/constants";
import { NotFoundError } from "../lib/errors";
import { getExtension } from "../lib/fileValidation";
import {
  chunkExtractionQueue,
  chunkingQueue,
  documentParsingQueue,
} from "../lib/queue";
import { storageService } from "./storageService";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Source = typeof schema.sources.$inferSelect;
type IngestionOperation = "create" | "append" | "replace";

/** Where an ingestion lands: an existing source, a custom ID, or a new source. */
export interface SourceTarget {
  orgId: string;
  workspaceId: string;
  userId: string;
  sourceId?: string;
  customId?: string;
  mode: "append" | "replace";
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface IngestTextInput extends SourceTarget {
  text: string;
}

export interface IngestFilesInput extends SourceTarget {
  files: File[];
  tier?: "balanced" | "max";
}

export interface FileIngestResult {
  fileName: string;
  sourceId: string;
  ingestionId: string;
  status: "processing" | "existing";
  // True when Stage 2 artifacts of identical bytes were reused from the workspace
  parseCacheHit: boolean;
}

export interface IngestTextResult {
  sourceId: string;
  ingestionId: string;
  chunkId?: string;
}

export class MemoryIngestService {
  /**
   * Ingest plain text into a source. Enforces the fast-path threshold:
   * - <= FAST_PATH_CHAR_LIMIT chars: one chunk, straight to extraction
   * - longer text: sent to the chunker
   */
  async ingestText(input: IngestTextInput): Promise<IngestTextResult> {
    const isFastPath = input.text.length <= FAST_PATH_CHAR_LIMIT;

    const { scope, chunkId } = await db.transaction(async (tx) => {
      const { source, operation } = await this.resolveSource(tx, input);

      const [ingestion] = await tx
        .insert(schema.ingestions)
        .values({
          sourceId: source.id,
          orgId: input.orgId,
          workspaceId: input.workspaceId,
          createdByUserId: input.userId,
          operation,
          sourceType: "inline_text",
          rawText: input.text,
          status: isFastPath ? "indexing" : "queued",
          totalChunks: isFastPath ? 1 : 0,
        })
        .returning({ id: schema.ingestions.id });

      const scope: IngestionJobScope = {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        sourceId: source.id,
        ingestionId: ingestion.id,
      };

      if (!isFastPath) {
        return { scope, chunkId: undefined };
      }

      const [chunk] = await tx
        .insert(schema.chunks)
        .values({
          ...scope,
          chunkIndex: 0,
          chunkStartOffset: 0,
          chunkEndOffset: input.text.length,
          rawText: input.text,
        })
        .returning({ id: schema.chunks.id });

      return { scope, chunkId: chunk.id };
    });

    // Jobs are enqueued only after the rows they reference are committed
    if (chunkId) {
      const jobPayload: ChunkExtractionJobData = {
        ...scope,
        chunkId,
        rawText: input.text,
        chunkIndex: 0,
        chunkStartOffset: 0,
        chunkEndOffset: input.text.length,
        headingPath: null,
      };
      await chunkExtractionQueue.add(CHUNK_EXTRACTION_QUEUE, jobPayload);
    } else {
      const jobPayload: ChunkingJobData = {
        ...scope,
        sourceType: "inline_text",
        rawTextInline: input.text,
        fileExtension: ".txt",
      };
      await chunkingQueue.add(CHUNKING_QUEUE, jobPayload);
    }

    return {
      sourceId: scope.sourceId,
      ingestionId: scope.ingestionId,
      chunkId,
    };
  }

  /**
   * Ingest file uploads. Without a source target, each file becomes its own
   * source. With `sourceId`/`customId`, every file is an ingestion of that one
   * source (the first file applies `mode`, later files append).
   *
   * Identical bytes already in the source are reported as `existing`.
   * Identical bytes elsewhere in the workspace reuse the stored raw file and,
   * for binary documents, the parsed Markdown, so Stage 2 is not paid twice.
   */
  async ingestFiles(input: IngestFilesInput): Promise<FileIngestResult[]> {
    const results: FileIngestResult[] = [];
    const sharedTarget = Boolean(input.sourceId || input.customId);
    let sharedSourceId: string | undefined;

    for (const [index, file] of input.files.entries()) {
      const buffer = await file.arrayBuffer();
      const fileHash = await sha256Hex(buffer);
      const ext = getExtension(file.name);
      const isBinary = ext in BINARY_EXTENSIONS;

      const target: SourceTarget = sharedTarget
        ? {
            ...input,
            sourceId: sharedSourceId ?? input.sourceId,
            customId: sharedSourceId ? undefined : input.customId,
            mode: index === 0 ? input.mode : "append",
          }
        : {
            ...input,
            title: input.files.length === 1 ? input.title : undefined,
          };

      const prepared = await db.transaction(async (tx) => {
        const { source, operation } = await this.resolveSource(tx, {
          ...target,
          title: target.title ?? file.name,
        });

        const duplicate = await this.findLiveIngestionByHash(
          tx,
          source.id,
          fileHash,
        );
        if (duplicate) {
          return { kind: "existing" as const, source, ingestionId: duplicate };
        }

        const cached = await this.findParseCache(
          tx,
          input.workspaceId,
          fileHash,
        );
        const reuseParse = isBinary && Boolean(cached?.markdownStorageKey);

        // Upload novel bytes; identical bytes in the workspace reuse the stored object
        const ingestionId = crypto.randomUUID();
        const rawStorageKey =
          cached?.rawStorageKey ??
          (await storageService.uploadFile(Buffer.from(buffer), file.name, {
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            ingestionId,
          }));

        await tx.insert(schema.ingestions).values({
          id: ingestionId,
          sourceId: source.id,
          orgId: input.orgId,
          workspaceId: input.workspaceId,
          createdByUserId: input.userId,
          operation,
          sourceType: isBinary ? "binary_document" : "text_file",
          fileName: file.name,
          mimeType: isBinary
            ? BINARY_EXTENSIONS[ext][0]
            : file.type || "text/plain",
          fileSizeBytes: file.size,
          fileHash,
          rawStorageKey,
          convertedPdfStorageKey: reuseParse
            ? cached?.convertedPdfStorageKey
            : null,
          markdownStorageKey: reuseParse ? cached?.markdownStorageKey : null,
          parseMetadata: reuseParse
            ? { ...(cached?.parseMetadata ?? {}), parseCacheHit: true }
            : {},
          parsingTier: isBinary ? (input.tier ?? "balanced") : null,
        });

        return {
          kind: "new" as const,
          source,
          ingestionId,
          rawStorageKey,
          markdownStorageKey: reuseParse ? cached?.markdownStorageKey : null,
        };
      });

      sharedSourceId = sharedTarget ? prepared.source.id : undefined;

      if (prepared.kind === "existing") {
        results.push({
          fileName: file.name,
          sourceId: prepared.source.id,
          ingestionId: prepared.ingestionId,
          status: "existing",
          parseCacheHit: false,
        });
        continue;
      }

      const scope: IngestionJobScope = {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        sourceId: prepared.source.id,
        ingestionId: prepared.ingestionId,
      };

      if (prepared.markdownStorageKey) {
        // Parse cache hit: chunk the previously parsed Markdown directly
        await chunkingQueue.add(CHUNKING_QUEUE, {
          ...scope,
          sourceType: "text_file",
          storageKey: prepared.markdownStorageKey,
          fileName: file.name,
          fileExtension: ".md",
        });
      } else if (isBinary) {
        const jobPayload: DocumentParsingJobData = {
          ...scope,
          storageKey: prepared.rawStorageKey,
          fileName: file.name,
          fileExtension: ext,
          tier: input.tier ?? "balanced",
        };
        await documentParsingQueue.add(DOCUMENT_PARSING_QUEUE, jobPayload);
      } else {
        const jobPayload: ChunkingJobData = {
          ...scope,
          sourceType: "text_file",
          storageKey: prepared.rawStorageKey,
          fileName: file.name,
          fileExtension: ext,
        };
        await chunkingQueue.add(CHUNKING_QUEUE, jobPayload);
      }

      results.push({
        fileName: file.name,
        sourceId: prepared.source.id,
        ingestionId: prepared.ingestionId,
        status: "processing",
        parseCacheHit: Boolean(prepared.markdownStorageKey),
      });
    }

    return results;
  }

  /**
   * Finds or creates the target source and decides the ingestion operation.
   * - `sourceId`: must exist in the workspace (404 otherwise).
   * - `customId`: reused when it exists, created otherwise.
   * - neither: a new source.
   * `replace` deletes the source's previous ingestions (cascading to chunks
   * and evidence) and claims (cascading to their edges) before the new run.
   */
  private async resolveSource(
    tx: Transaction,
    target: SourceTarget,
  ): Promise<{ source: Source; operation: IngestionOperation }> {
    let source: Source | undefined;

    if (target.sourceId) {
      [source] = await tx
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.id, target.sourceId),
            eq(schema.sources.workspaceId, target.workspaceId),
          ),
        )
        .limit(1);
      if (!source) {
        throw new NotFoundError(`Source '${target.sourceId}'`);
      }
    } else if (target.customId) {
      [source] = await tx
        .insert(schema.sources)
        .values(newSourceValues(target))
        .onConflictDoNothing({
          target: [schema.sources.workspaceId, schema.sources.customId],
          where: sql`${schema.sources.customId} IS NOT NULL`,
        })
        .returning();
      if (source) {
        return { source, operation: "create" };
      }
      [source] = await tx
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.workspaceId, target.workspaceId),
            eq(schema.sources.customId, target.customId),
          ),
        )
        .limit(1);
    } else {
      [source] = await tx
        .insert(schema.sources)
        .values(newSourceValues(target))
        .returning();
      return { source, operation: "create" };
    }

    if (target.mode === "replace") {
      await tx
        .delete(schema.memoryClaims)
        .where(eq(schema.memoryClaims.sourceId, source.id));
      await tx
        .delete(schema.ingestions)
        .where(eq(schema.ingestions.sourceId, source.id));
    }

    const [updated] = await tx
      .update(schema.sources)
      .set({
        ...(target.title ? { title: target.title } : {}),
        ...(target.metadata
          ? {
              metadata: sql`${schema.sources.metadata} || ${JSON.stringify(target.metadata)}::jsonb`,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.sources.id, source.id))
      .returning();

    return { source: updated, operation: target.mode };
  }

  /** A non-failed ingestion of the same bytes in this source, if any. */
  private async findLiveIngestionByHash(
    tx: Transaction,
    sourceId: string,
    fileHash: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ id: schema.ingestions.id })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.sourceId, sourceId),
          eq(schema.ingestions.fileHash, fileHash),
          ne(schema.ingestions.status, "failed"),
        ),
      )
      .limit(1);
    return row?.id;
  }

  /**
   * Latest non-failed ingestion of identical bytes in the workspace with a
   * stored raw file, preferring one whose Markdown was already produced.
   */
  private async findParseCache(
    tx: Transaction,
    workspaceId: string,
    fileHash: string,
  ) {
    const [row] = await tx
      .select({
        rawStorageKey: schema.ingestions.rawStorageKey,
        convertedPdfStorageKey: schema.ingestions.convertedPdfStorageKey,
        markdownStorageKey: schema.ingestions.markdownStorageKey,
        parseMetadata: schema.ingestions.parseMetadata,
      })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.workspaceId, workspaceId),
          eq(schema.ingestions.fileHash, fileHash),
          ne(schema.ingestions.status, "failed"),
          isNotNull(schema.ingestions.rawStorageKey),
        ),
      )
      .orderBy(
        sql`${schema.ingestions.markdownStorageKey} IS NULL`,
        desc(schema.ingestions.createdAt),
      )
      .limit(1);
    return row;
  }
}

function newSourceValues(target: SourceTarget) {
  return {
    orgId: target.orgId,
    workspaceId: target.workspaceId,
    customId: target.customId ?? null,
    createdByUserId: target.userId,
    title: target.title ?? null,
    metadata: target.metadata ?? {},
  };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const memoryIngestService = new MemoryIngestService();
