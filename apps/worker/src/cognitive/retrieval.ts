import type { RetrievalStrategy } from "@whimsync/core";

/**
 * Step 4c helpers shared by the Postgres retriever and in-memory retrievers
 * (whimsync-evals): which signals a strategy uses, and reciprocal-rank
 * fusion of the ranked id lists.
 */

export function retrievalSignals(strategy: RetrievalStrategy) {
  return {
    vector: ["vector", "hybrid", "hybrid_recent"].includes(strategy),
    bm25: ["bm25", "hybrid", "hybrid_recent"].includes(strategy),
    recent: strategy === "hybrid_recent",
  };
}

/**
 * Fuses ranked id lists: score(id) = sum 1 / (k + rank). `pinned` ids (recent
 * same-source claims) are appended after the fused top-K when missing, so
 * they never push out a strong semantic/keyword match.
 */
export function reciprocalRankFusion(
  lists: string[][],
  options: { k: number; topK: number; pinned?: string[] },
): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (options.k + rank + 1));
    });
  }
  const fused = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .slice(0, options.topK);
  for (const id of options.pinned ?? []) {
    if (!fused.includes(id)) fused.push(id);
  }
  return fused;
}

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu;
export const tokenize = (text: string) =>
  (text.toLowerCase().match(TOKEN_RE) ?? []).filter((t) => t.length > 1);

/** Okapi BM25 over in-memory documents (used where ParadeDB is not available). */
export function bm25Rank(
  query: string,
  docs: { id: string; text: string }[],
  options: { k1?: number; b?: number } = {},
): string[] {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const terms = [...new Set(tokenize(query))];
  const tokenized = docs.map((d) => tokenize(d.text));
  const avg =
    tokenized.reduce((s, t) => s + t.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const tokens of tokenized) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return docs
    .map((doc, i) => {
      const tokens = tokenized[i] as string[];
      let score = 0;
      for (const term of terms) {
        const tf = tokens.filter((t) => t === term).length;
        if (!tf) continue;
        const n = df.get(term) ?? 0;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score +=
          (idf * tf * (k1 + 1)) /
          (tf + k1 * (1 - b + (b * tokens.length) / avg));
      }
      return { id: doc.id, score };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((d) => d.id);
}
