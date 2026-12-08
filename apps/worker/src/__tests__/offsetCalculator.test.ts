import { describe, expect, test } from "bun:test";
import { calculateChunkOffsets } from "../chunking";

const spans = (chunks: ReturnType<typeof calculateChunkOffsets>) =>
  chunks.map((c) => [
    c.chunkStartOffset,
    c.chunkEndOffset,
    c.offsetsApproximate,
  ]);

describe("calculateChunkOffsets", () => {
  test("chunks found verbatim get exact spans", () => {
    const source = "Alpha beta.\n\nGamma delta.";
    const result = calculateChunkOffsets(source, [
      { text: "Alpha beta." },
      { text: "Gamma delta." },
    ]);
    expect(spans(result)).toEqual([
      [0, 11, false],
      [13, 25, false],
    ]);
  });

  test("a chunk found only by its prefix is flagged approximate", () => {
    const source = "function load() {\n  return fetchEverything();\n}";
    const result = calculateChunkOffsets(source, [
      // Whitespace rewritten by the code splitter
      { text: "function load() {\n    return fetchEverything();\n}" },
    ]);
    expect(result[0].chunkStartOffset).toBe(0);
    expect(result[0].offsetsApproximate).toBe(true);
  });

  test("an unlocated chunk is placed between its neighbours, inside the document", () => {
    const source = "First part here. Middle text. Last part here.";
    const result = calculateChunkOffsets(source, [
      { text: "First part here." },
      { text: "<<synthesized summary that is not in the source>>" },
      { text: "Last part here." },
    ]);
    const [first, middle, last] = result;

    expect(first.offsetsApproximate).toBe(false);
    expect(last.offsetsApproximate).toBe(false);
    expect(middle.offsetsApproximate).toBe(true);
    expect(middle.chunkStartOffset).toBe(first.chunkEndOffset);
    expect(middle.chunkEndOffset).toBeLessThanOrEqual(source.length);
    // Start offsets never decrease
    const starts = result.map((c) => c.chunkStartOffset as number);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  test("an unlocated final chunk is clamped to the document length", () => {
    const source = "Only this text.";
    const result = calculateChunkOffsets(source, [
      { text: "Only this text." },
      { text: "A long chunk that does not appear anywhere in the source." },
    ]);
    expect(spans(result)).toEqual([
      [0, 15, false],
      [15, 15, true],
    ]);
  });
});
