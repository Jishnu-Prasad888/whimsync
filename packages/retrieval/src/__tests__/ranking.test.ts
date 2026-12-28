import { describe, expect, test } from "bun:test";
import { bm25QueryText, searchQueryText } from "../ranking";
import { fuseCandidates } from "../search";

describe("searchQueryText", () => {
  test("keeps one-letter terms that dreaming drops", () => {
    expect(searchQueryText("C# vs C++")).toBe("c vs");
    expect(bm25QueryText("C# vs C++")).toBe("vs");
  });

  test("drops stopwords, one-letter words and contraction endings", () => {
    expect(searchQueryText("What's a plan I should have for R?")).toBe(
      "plan r",
    );
  });

  test("keeps a query made only of stopwords", () => {
    expect(searchQueryText("The Who")).toBe("the who");
  });

  test("is empty without any word, and capped at 128 terms", () => {
    expect(searchQueryText("?! ...")).toBe("");
    const long = Array.from({ length: 200 }, (_, i) => `term${i}`).join(" ");
    expect(searchQueryText(long).split(" ")).toHaveLength(128);
  });
});

describe("fuseCandidates", () => {
  test("orders claims and chunks by distance instead of alternating them", () => {
    const scores = fuseCandidates({
      claimVector: [{ id: "far", distance: 0.9 }],
      chunkVector: [
        { id: "second", distance: 0.2 },
        { id: "first", distance: 0.1 },
      ],
      claimBm25: [],
      chunkBm25: [],
    });
    expect([...scores.keys()]).toEqual([
      "chunk:first",
      "chunk:second",
      "claim:far",
    ]);
    expect(scores.get("chunk:first")).toBeCloseTo(1 / 61);
  });

  test("adds up the scores of a row found by both vector and BM25", () => {
    const scores = fuseCandidates({
      claimVector: [{ id: "a", distance: 0.1 }],
      chunkVector: [],
      claimBm25: ["a"],
      chunkBm25: ["b"],
    });
    expect(scores.get("claim:a")).toBeCloseTo(2 / 61);
    expect(scores.get("chunk:b")).toBeCloseTo(1 / 61);
  });
});
