import { describe, expect, test } from "bun:test";
import { getPgErrorCode } from "../lib/pgErrorMap";

describe("getPgErrorCode", () => {
  test("reads the SQLSTATE from a driver error", () => {
    expect(getPgErrorCode({ code: "23505" })).toBe("23505");
  });

  test("reads the SQLSTATE from a Drizzle-wrapped error's cause", () => {
    const wrapped = new Error("Failed query", {
      cause: { code: "22P02" },
    });
    expect(getPgErrorCode(wrapped)).toBe("22P02");
  });

  test("returns undefined for errors without a code", () => {
    expect(getPgErrorCode(new Error("boom"))).toBeUndefined();
    expect(getPgErrorCode(null)).toBeUndefined();
  });
});
