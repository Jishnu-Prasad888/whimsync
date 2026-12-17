import type { ChunkItem, PositionedChunk } from "../types";

/**
 * Sequential monotonic character offset calculator.
 * Scans forward through sourceText to find chunk boundaries.
 *
 * Every chunk gets non-null offsets within `[0, sourceText.length]`, and start
 * offsets never decrease. Chunks found verbatim get exact spans. Chunks found
 * only by a text prefix, or not found at all (chunkers can rewrite code or
 * pretty-print JSON), get an estimated span and `offsetsApproximate: true`.
 */
export function calculateChunkOffsets(
  sourceText: string,
  chunks: ChunkItem[],
): PositionedChunk[] {
  let currentSearchIndex = 0;
  let matchedCount = 0;

  const result = chunks.map((chunk) => {
    // A heading path prepended by the Markdown splitter is not in the source
    const text = chunk.text.slice(chunk.headingPrefixLength ?? 0);

    // 1. Try finding exact chunk text (or CRLF-aligned if sourceText uses \r\n)
    let start = sourceText.indexOf(text, currentSearchIndex);
    let matchedLength = text.length;
    let approximate = false;

    if (start === -1 && sourceText.includes("\r\n")) {
      const crlfText = text.replace(/\r?\n/g, "\r\n");
      start = sourceText.indexOf(crlfText, currentSearchIndex);
      if (start !== -1) {
        matchedLength = crlfText.length;
      }
    }

    // 2. If not found (e.g. AST signature injection or JSON pretty-printing altered indentation),
    // search for first 35 non-whitespace chars
    if (start === -1) {
      const prefix = text
        .replace(/```[a-zA-Z0-9_-]*\r?\n/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 35);

      if (prefix.length >= 10) {
        start = sourceText.indexOf(prefix, currentSearchIndex);
        // Only the start was found; the end is estimated from the chunk length
        approximate = start !== -1;
      }
    }

    if (start !== -1) {
      const end = approximate
        ? estimatePrefixEnd(sourceText, start, text)
        : Math.min(start + matchedLength, sourceText.length);
      currentSearchIndex = start + 1; // Monotonic forward progress
      matchedCount++;
      return {
        ...chunk,
        chunkStartOffset: start,
        chunkEndOffset: end,
        offsetsApproximate: approximate,
      };
    }

    return {
      ...chunk,
      chunkStartOffset: null,
      chunkEndOffset: null,
      offsetsApproximate: true,
    };
  });

  estimateMissingOffsets(sourceText.length, result);

  // Wait until missing chunks have a start before capping estimated spans.
  for (let index = 0; index < result.length - 1; index++) {
    const chunk = result[index];
    const nextStart = result[index + 1].chunkStartOffset;
    if (
      chunk.offsetsApproximate &&
      chunk.chunkStartOffset != null &&
      chunk.chunkEndOffset != null &&
      nextStart != null &&
      chunk.chunkEndOffset > nextStart
    ) {
      chunk.chunkEndOffset = Math.max(chunk.chunkStartOffset, nextStart);
    }
  }

  if (chunks.length > 0) {
    console.log(
      `[OffsetCalculator] Computed monotonic offsets: ${matchedCount}/${chunks.length} chunks mapped sequentially`,
    );
  }

  return result;
}

// Count each line ending as one logical character but return a source index.
function estimatePrefixEnd(
  sourceText: string,
  start: number,
  chunkText: string,
) {
  const length = chunkText.replace(/\r\n/g, "\n").length;
  let end = start;
  for (let index = 0; index < length && end < sourceText.length; index++) {
    end += sourceText.startsWith("\r\n", end) ? 2 : 1;
  }
  return end;
}

/**
 * Places chunks that were not found between their neighbours: from the
 * previous chunk's end (never before its start) up to the next located
 * chunk's start, clamped to the document. Mutates `chunks` in place, so
 * afterwards every chunk has both offsets (the `asserts` return type).
 */
function estimateMissingOffsets(
  sourceLength: number,
  chunks: ChunkItem[],
): asserts chunks is PositionedChunk[] {
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk.chunkStartOffset != null) {
      continue;
    }

    const previous = chunks[i - 1];
    // Later chunks still without offsets are filled on later iterations
    const nextLocated = chunks
      .slice(i + 1)
      .find((c) => c.chunkStartOffset != null);
    const lowerBound = previous?.chunkStartOffset ?? 0;
    const upperBound = nextLocated?.chunkStartOffset ?? sourceLength;

    const start = Math.max(
      lowerBound,
      Math.min(previous?.chunkEndOffset ?? 0, upperBound),
    );
    chunk.chunkStartOffset = start;
    chunk.chunkEndOffset = Math.max(
      start,
      Math.min(
        start + chunk.text.length - (chunk.headingPrefixLength ?? 0),
        upperBound,
      ),
    );
  }
}
