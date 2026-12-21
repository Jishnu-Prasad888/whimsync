import { detectPureCodeLanguage, isJson, isMarkdown } from "./detectors";
import { calculateChunkOffsets } from "./offsets";
import {
  splitJsonContent,
  splitMarkdownContent,
  splitPlainText,
  splitPureCode,
} from "./splitters";
import {
  CHUNK_SIZE,
  type ChunkItem,
  type ChunkRoute,
  type PositionedChunk,
} from "./types";

const routed = async (
  route: ChunkRoute,
  chunks: ChunkItem[] | Promise<ChunkItem[]>,
): Promise<ChunkItem[]> => (await chunks).map((c) => ({ ...c, route }));

export interface RouteAndChunkOptions {
  fileExtension?: string | null;
  maxChunkSize?: number;
}

/**
 * The splitter a document is routed to:
 * 1. explicit extension (.json, .md, .markdown),
 * 2. content detection (JSON, Markdown, pure code) for inline text,
 *    extensionless files or generic .txt,
 * 3. plain text.
 */
export function routeOf(
  sourceText: string,
  fileExtension?: string | null,
): { route: ChunkRoute; language?: string } {
  const ext = fileExtension?.toLowerCase() || "";
  if (ext === ".json") return { route: "json" };
  if (ext === ".md" || ext === ".markdown") return { route: "markdown" };
  if (isJson(sourceText)) return { route: "json" };
  if (isMarkdown(sourceText)) return { route: "markdown" };
  const language = detectPureCodeLanguage(sourceText);
  if (language) return { route: "code", language };
  return { route: "plain_text" };
}

/**
 * ChunkerEngine orchestrates content detection, routing, splitting, and offset computation.
 */
export class ChunkerEngine {
  /** Routes content (see `routeOf`) and splits it with the chosen splitter. */
  async routeAndChunk(
    sourceText: string,
    fileExtension?: string | null,
    maxChunkSize: number = CHUNK_SIZE,
  ): Promise<ChunkItem[]> {
    const { route, language } = routeOf(sourceText, fileExtension);
    console.log(
      `[ChunkerEngine] Routing document (${sourceText.length} chars) | ext='${fileExtension?.toLowerCase() || "none"}' | maxChunkSize=${maxChunkSize} -> ${route}${language ? ` (${language})` : ""}`,
    );
    switch (route) {
      case "json":
        return routed(route, splitJsonContent(sourceText, maxChunkSize));
      case "markdown":
        return routed(route, splitMarkdownContent(sourceText, maxChunkSize));
      case "code":
        return routed(
          route,
          splitPureCode(sourceText, language as string, maxChunkSize),
        );
      default:
        return routed(route, splitPlainText(sourceText, maxChunkSize));
    }
  }

  /**
   * Computes monotonic character offsets for all chunks.
   */
  calculateOffsets(sourceText: string, chunks: ChunkItem[]): PositionedChunk[] {
    return calculateChunkOffsets(sourceText, chunks);
  }

  /**
   * Convenience all-in-one method: routes, splits, and computes offsets.
   */
  async process(
    sourceText: string,
    options?: RouteAndChunkOptions,
  ): Promise<PositionedChunk[]> {
    const chunks = await this.routeAndChunk(
      sourceText,
      options?.fileExtension,
      options?.maxChunkSize,
    );
    const withOffsets = this.calculateOffsets(sourceText, chunks);
    console.log(
      `[ChunkerEngine] Chunking pipeline finished: ${withOffsets.length} chunk(s) produced`,
    );
    return withOffsets;
  }

  // Backward-compatibility aliases
  isJson(content: string): boolean {
    return isJson(content);
  }

  isMarkdown(content: string): boolean {
    return isMarkdown(content);
  }

  detectPureCodeLanguage(content: string): string | null {
    return detectPureCodeLanguage(content);
  }

  async splitJson(
    jsonText: string,
    maxChunkSize: number = CHUNK_SIZE,
  ): Promise<ChunkItem[]> {
    return splitJsonContent(jsonText, maxChunkSize);
  }

  async splitMarkdown(
    markdownText: string,
    maxChunkSize: number = CHUNK_SIZE,
  ): Promise<ChunkItem[]> {
    return splitMarkdownContent(markdownText, maxChunkSize);
  }

  async splitCode(
    codeText: string,
    language: string,
    maxChunkSize: number = CHUNK_SIZE,
  ): Promise<ChunkItem[]> {
    return splitPureCode(codeText, language, maxChunkSize);
  }

  async splitPlainText(
    text: string,
    maxChunkSize: number = CHUNK_SIZE,
  ): Promise<ChunkItem[]> {
    return splitPlainText(text, maxChunkSize);
  }
}

export const chunkerEngine = new ChunkerEngine();
