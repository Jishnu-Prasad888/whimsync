import { CHUNK_SIZE, type ChunkItem } from "../types";
import { createProseSplitter } from "./proseSplitter";

/**
 * Splits plain text using LangChain's RecursiveCharacterTextSplitter.
 */
export async function splitPlainText(
  text: string,
  maxChunkSize: number = CHUNK_SIZE,
  chunkOverlap: number = 100,
): Promise<ChunkItem[]> {
  const splitter = createProseSplitter(maxChunkSize, chunkOverlap);

  const docs = await splitter.createDocuments([text]);
  return docs.map((doc) => ({
    text: doc.pageContent.trim(),
    headingPath: null,
  }));
}
