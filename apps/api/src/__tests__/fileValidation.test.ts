import { describe, expect, test } from "bun:test";
import { getExtension, isTextLike } from "../lib/fileValidation";

// Larger than one stream chunk, so the interesting bytes arrive later
const PADDING = "a".repeat(3 * 1024 * 1024);
const file = (...parts: BlobPart[]) => new File(parts, "notes.txt");

describe("isTextLike", () => {
  test("accepts UTF-8 whose characters span stream chunks", async () => {
    expect(await isTextLike(file("a", "é€😀".repeat(200_000)))).toBe(true);
  });

  test("rejects a NUL byte anywhere in the file", async () => {
    expect(await isTextLike(file("\0abc"))).toBe(false);
    expect(await isTextLike(file(PADDING, "\0"))).toBe(false);
  });

  test("rejects invalid UTF-8 late in the file", async () => {
    const invalid = new Uint8Array([0xff, 0xfe]);
    expect(await isTextLike(file(PADDING, invalid, "tail"))).toBe(false);
  });

  test("rejects a file that ends in the middle of a character", async () => {
    const truncated = new Uint8Array([0xe2, 0x82]); // first 2 of 3 bytes of "€"
    expect(await isTextLike(file("price: ", truncated))).toBe(false);
  });
});

describe("getExtension", () => {
  test("is lowercase, uses the last dot and is empty without one", () => {
    expect(getExtension("Report.final.PDF")).toBe(".pdf");
    expect(getExtension("README")).toBe("");
  });
});
