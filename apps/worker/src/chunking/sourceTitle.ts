const MAX_TITLE_WORDS = 10;
const MAX_TITLE_CHARS = 80;

/**
 * Title for a source that was given none: the opening words of its first
 * chunk, on one line and without Markdown heading markers. Null when the
 * chunk has no text.
 */
export function deriveSourceTitle(chunkText: string): string | null {
  const words = chunkText
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_TITLE_WORDS);
  if (words.length === 0) return null;

  while (words.length > 1 && words.join(" ").length > MAX_TITLE_CHARS) {
    words.pop();
  }
  // By code point, so a long first word is never cut inside a character
  return Array.from(words.join(" ")).slice(0, MAX_TITLE_CHARS).join("");
}
