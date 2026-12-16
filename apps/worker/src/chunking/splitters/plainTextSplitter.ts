import { CHUNK_SIZE, type ChunkItem } from "../types";
import { maxOverlapFor, overlapStart, splitProse } from "./proseSplitter";

/**
 * Splits plain text on blank lines, then line breaks, sentence ends and
 * spaces. A chunk cut mid-paragraph starts with ~150 characters of the
 * previous one (100–200, from a sentence or word start); a chunk after a blank
 * line has none. Overlap and text together stay within `maxChunkSize`.
 * `maxOverlap` caps the overlap further; `0` turns it off.
 */
export async function splitPlainText(
  text: string,
  maxChunkSize: number = CHUNK_SIZE,
  maxOverlap?: number,
): Promise<ChunkItem[]> {
  const overlap = Math.min(
    maxOverlap ?? Number.POSITIVE_INFINITY,
    maxOverlapFor(maxChunkSize),
  );
  const fitsWhole = text.trim().length <= maxChunkSize;
  const spans = splitProse(
    text,
    fitsWhole ? maxChunkSize : maxChunkSize - overlap,
  );

  return spans.map((span, i) => {
    const from =
      span.breakBefore === "inline"
        ? overlapStart(text, spans[i - 1].start, span.start, overlap)
        : span.start;
    return { text: text.slice(from, span.end), headingPath: null };
  });
}
