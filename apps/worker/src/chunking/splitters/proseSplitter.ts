import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

/**
 * Prose splitter that keeps a separator with the text it follows.
 *
 * `RecursiveCharacterTextSplitter` defaults to `keepSeparator: true`, which
 * splits with a lookahead (`(?=<separator>)`) so the separator lands at the
 * start of the next piece: a chunk can begin with ". " and the period no
 * longer ends the sentence that owns it. Splitting with a lookbehind instead
 * leaves the punctuation at the end of the preceding piece, which is both the
 * readable shape and the verbatim one.
 */
export class ProseSplitter extends RecursiveCharacterTextSplitter {
  protected override splitOnSeparator(
    text: string,
    separator: string,
  ): string[] {
    if (!separator) {
      return text.split("");
    }
    if (!this.keepSeparator) {
      return text.split(separator).filter((piece) => piece !== "");
    }
    const escaped = separator.replace(/[/\-\\^$*+?.()|[\]{}]/g, "\\$&");
    return text
      .split(new RegExp(`(?<=${escaped})`))
      .filter((piece) => piece !== "");
  }
}

/** Split prose of one section, keeping sentence punctuation with its sentence. */
export function createProseSplitter(
  chunkSize: number,
  chunkOverlap = 0,
): ProseSplitter {
  return new ProseSplitter({
    chunkSize,
    chunkOverlap,
    separators: ["\n\n", "\n", ". ", " ", ""],
  });
}
