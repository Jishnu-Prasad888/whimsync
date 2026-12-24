import { describe, expect, test } from "bun:test";
import { deriveSourceTitle } from "../chunking/sourceTitle";

describe("deriveSourceTitle", () => {
  test("collapses whitespace and drops heading markers", () => {
    expect(deriveSourceTitle("# Guide\r\n\n## Install\n\tRun  it.")).toBe(
      "Guide Install Run it.",
    );
    expect(deriveSourceTitle("Fix issue #42 in C# code")).toBe(
      "Fix issue #42 in C# code",
    );
  });

  test("keeps at most ten words and 80 characters, cut between words", () => {
    expect(deriveSourceTitle("one ".repeat(20))).toBe("one ".repeat(10).trim());
    const title = deriveSourceTitle("fifteen-letters ".repeat(10));
    expect(title).toBe("fifteen-letters ".repeat(5).trim());
  });

  test("cuts a single long word without splitting a character", () => {
    expect(deriveSourceTitle("😀".repeat(100))).toBe("😀".repeat(80));
  });

  test("returns null for blank text", () => {
    expect(deriveSourceTitle(" \n ")).toBeNull();
  });
});
