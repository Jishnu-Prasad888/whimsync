import { describe, expect, test } from "bun:test";
import { calculateChunkOffsets } from "../chunking/offsets/offsetCalculator";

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

  test("a prepended heading path is skipped when locating a chunk", () => {
    const source = "# Title\n\nFirst paragraph.\n\nSecond paragraph.";
    const prefix = "# Title\n\n";
    const result = calculateChunkOffsets(source, [
      { text: source.slice(0, 25) },
      {
        text: `${prefix}Second paragraph.`,
        headingPrefixLength: prefix.length,
      },
    ]);
    expect(spans(result)).toEqual([
      [0, 25, false],
      [27, 44, false],
    ]);
  });

  test("overlapping chunks get exact, increasing spans", () => {
    const source = "One two three. Four five six. Seven eight nine.";
    const result = calculateChunkOffsets(source, [
      { text: "One two three. Four five six." },
      { text: "Four five six. Seven eight nine." },
    ]);
    expect(spans(result)).toEqual([
      [0, 29, false],
      [15, 47, false],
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
    expect(middle.chunkEndOffset).toBe(last.chunkStartOffset);
    // Start offsets never decrease
    const starts = result.map((c) => c.chunkStartOffset as number);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  test("consecutive unlocated chunks stay inside the gap before located text", () => {
    const source = "First. Last.";
    expect(
      spans(
        calculateChunkOffsets(source, [
          { text: "First." },
          { text: "A long synthesized summary." },
          { text: "Another synthesized summary." },
          { text: "Last." },
        ]),
      ),
    ).toEqual([
      [0, 6, false],
      [6, 7, true],
      [7, 7, true],
      [7, 12, false],
    ]);
  });

  test("prefix estimates count the source's CRLF and LF line endings", () => {
    const prefix = "A sufficiently long alphabetic line";
    expect(prefix).toHaveLength(35);
    const firstChunk = `${prefix}\nrewritten`;
    const secondPrefix = "Another sufficiently long prefix!!!";
    expect(secondPrefix).toHaveLength(35);
    const secondChunk = `${secondPrefix}\nshort`;
    const firstSource = `${prefix}\r\noriginal!`;
    const secondSource = `${secondPrefix}\nother`;
    const source = `${firstSource}\n${secondSource}\nTail.`;

    expect(
      spans(
        calculateChunkOffsets(source, [
          { text: firstChunk },
          { text: secondChunk },
          { text: "Tail." },
        ]),
      ),
    ).toEqual([
      [0, firstSource.length, true],
      [
        firstSource.length + 1,
        firstSource.length + 1 + secondSource.length,
        true,
      ],
      [source.length - 5, source.length, false],
    ]);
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
