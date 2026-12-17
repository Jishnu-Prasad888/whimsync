/**
 * What separated a prose span from the one before it:
 * - `paragraph`: a blank line (`\n\n`), a clean break that needs no overlap.
 * - `inline`: a line break, sentence end, space or hard cut inside a paragraph.
 */
export type ProseBreak = "paragraph" | "inline";

/** A `[start, end)` slice of the prose text, trimmed of surrounding whitespace. */
export interface ProseSpan {
  start: number;
  end: number;
  /** Separator before this span; `null` for the first span of the text. */
  breakBefore: ProseBreak | null;
}

/** Overlap carried into a chunk that starts mid-paragraph. */
export const PROSE_OVERLAP = { min: 100, target: 150, max: 200 } as const;

interface Separator {
  pattern: RegExp;
  /** Capture group 1 holds the text that stays at the end of the left span. */
  keepsLeft: boolean;
}

// Coarsest first. The sentence separator keeps its punctuation (and closing
// quotes or brackets) on the sentence it ends, and skips a period followed by
// a lowercase letter or digit ("fig. 3", "e.g. the"), which rarely ends one.
// It only starts at the first mark of a punctuation run, so a long run with
// no whitespace after it is scanned once, not once per mark (quadratic), and
// the lookahead sees past all the whitespace, so "fig.  3" stays together.
const SEPARATORS: Separator[] = [
  { pattern: /\n[ \t\r]*\n\s*/g, keepsLeft: false },
  { pattern: /\n\s*/g, keepsLeft: false },
  {
    pattern: /(?<![.!?])([.!?]+["')\]]*)\s+(?![\s\p{Ll}\p{N}])/gu,
    keepsLeft: true,
  },
  { pattern: /\s+/g, keepsLeft: false },
];

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

function trimSpan(
  text: string,
  start: number,
  end: number,
): [number, number] | null {
  let s = start;
  let e = end;
  while (s < e && isSpace(text[s])) s++;
  while (e > s && isSpace(text[e - 1])) e--;
  return s < e ? [s, e] : null;
}

/**
 * Splits `text[start, end)` into trimmed spans of at most `budget` characters,
 * trying blank lines, then line breaks, sentence ends, spaces and finally a
 * hard cut. Spans are exact slices of `text`, so they stay verbatim.
 */
export function splitProse(
  text: string,
  budget: number,
  start = 0,
  end = text.length,
): ProseSpan[] {
  const trimmed = trimSpan(text, start, end);
  if (!trimmed) return [];
  return splitRange(text, trimmed[0], trimmed[1], Math.max(1, budget), 0);
}

function splitRange(
  text: string,
  start: number,
  end: number,
  budget: number,
  level: number,
): ProseSpan[] {
  if (end - start <= budget) {
    return [{ start, end, breakBefore: null }];
  }
  if (level >= SEPARATORS.length) {
    const spans: ProseSpan[] = [];
    for (let s = start; s < end; s += budget) {
      const span = trimSpan(text, s, Math.min(s + budget, end));
      if (span) {
        spans.push({
          start: span[0],
          end: span[1],
          breakBefore: spans.length > 0 ? "inline" : null,
        });
      }
    }
    return spans;
  }

  const atoms = findAtoms(text, start, end, SEPARATORS[level]);
  if (atoms.length <= 1) {
    return splitRange(text, start, end, budget, level + 1);
  }

  const kind: ProseBreak = level === 0 ? "paragraph" : "inline";
  const spans: ProseSpan[] = [];
  let current: ProseSpan | null = null;
  const flush = () => {
    if (current) spans.push(current);
    current = null;
  };

  for (const [atomStart, atomEnd] of atoms) {
    if (atomEnd - atomStart > budget) {
      flush();
      const parts = splitRange(text, atomStart, atomEnd, budget, level + 1);
      parts[0].breakBefore = spans.length > 0 ? kind : null;
      spans.push(...parts);
    } else if (current && atomEnd - current.start <= budget) {
      current.end = atomEnd;
    } else {
      flush();
      current = {
        start: atomStart,
        end: atomEnd,
        breakBefore: spans.length > 0 ? kind : null,
      };
    }
  }
  flush();
  return spans;
}

/** Non-empty trimmed `[start, end)` pieces of a range, cut at `separator`. */
function findAtoms(
  text: string,
  start: number,
  end: number,
  separator: Separator,
): Array<[number, number]> {
  const atoms: Array<[number, number]> = [];
  const pattern = new RegExp(separator.pattern);
  const slice = text.slice(start, end);
  let cursor = start;
  for (const match of slice.matchAll(pattern)) {
    const kept = separator.keepsLeft ? (match[1]?.length ?? 0) : 0;
    const atomEnd = start + match.index + kept;
    const span = trimSpan(text, cursor, atomEnd);
    if (span) atoms.push(span);
    cursor = start + match.index + match[0].length;
  }
  const tail = trimSpan(text, cursor, end);
  if (tail) atoms.push(tail);
  return atoms;
}

/** Largest overlap that fits a chunk with `available` characters for text. */
export function maxOverlapFor(available: number): number {
  return Math.max(0, Math.min(PROSE_OVERLAP.max, Math.floor(available / 4)));
}

const SENTENCE_END = /[.!?]+["')\]]*\s+$/;
const LOWER_OR_DIGIT = /[\p{Ll}\p{N}]/u;

/**
 * Where a chunk starting at `currentStart` should begin so it repeats the end
 * of the previous span (which starts at `previousStart`): about 150
 * characters, between 100 and 200, starting at a sentence start if one is in
 * range, else at a word start. Scaled down to `maxOverlap` (the minimum to two
 * thirds of it) for small chunk sizes. Never repeats the whole previous span
 * and never starts mid-word: without a word start in range it shrinks to the
 * nearest one, or returns `currentStart` (no overlap).
 */
export function overlapStart(
  text: string,
  previousStart: number,
  currentStart: number,
  maxOverlap: number,
): number {
  const max = Math.min(PROSE_OVERLAP.max, maxOverlap);
  if (max <= 0 || currentStart <= previousStart) return currentStart;
  const target = Math.min(PROSE_OVERLAP.target, max);
  // Scaled with `max` so small chunk sizes still leave a range to search for
  // a sentence or word start
  const min = Math.min(PROSE_OVERLAP.min, Math.floor((max * 2) / 3));

  // Strictly after the previous span's start, so a chunk never repeats it
  // whole (its start offset would then equal the previous one's)
  const lo = Math.max(previousStart + 1, currentStart - max);
  const hi = Math.max(lo, currentStart - min);
  const ideal = currentStart - target;
  const isWordStart = (p: number) =>
    p < currentStart && !isSpace(text[p]) && isSpace(text[p - 1]);

  let bestSentence = -1;
  let bestWord = -1;
  for (let p = lo; p <= hi; p++) {
    if (!isWordStart(p)) continue;
    const closer = (best: number) =>
      best === -1 || Math.abs(p - ideal) < Math.abs(best - ideal);
    const sentenceStart =
      SENTENCE_END.test(text.slice(Math.max(0, p - 8), p)) &&
      !LOWER_OR_DIGIT.test(text[p]);
    if (sentenceStart && closer(bestSentence)) bestSentence = p;
    if (closer(bestWord)) bestWord = p;
  }
  if (bestSentence !== -1) return bestSentence;
  if (bestWord !== -1) return bestWord;

  // No word start in range: take a shorter overlap from the nearest one
  for (let p = hi + 1; p < currentStart; p++) {
    if (isWordStart(p)) return p;
  }
  return currentStart;
}
