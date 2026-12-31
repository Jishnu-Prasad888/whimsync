import { generateTextEmbedding } from "@whimsync/ai";

const EMBEDDING_TIMEOUT_MS = 5000;

/** Embeds one text while a request waits, so it gives up after a few seconds. */
export const embedWithTimeout = (text: string): Promise<number[]> =>
  generateTextEmbedding(text, {
    abortSignal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
  });
