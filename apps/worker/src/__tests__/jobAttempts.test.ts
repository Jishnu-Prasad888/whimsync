import { describe, expect, test } from "bun:test";
import { UnrecoverableError } from "bullmq";
import { isFinalAttempt } from "../services/jobAttempts";

const job = (attemptsMade: number, attempts?: number) => ({
  attemptsMade,
  opts: { attempts },
});

describe("isFinalAttempt", () => {
  test("earlier attempts of a retried job are not final", () => {
    expect(isFinalAttempt(job(0, 3))).toBe(false);
    expect(isFinalAttempt(job(1, 3))).toBe(false);
  });

  test("the last allowed attempt is final", () => {
    expect(isFinalAttempt(job(2, 3))).toBe(true);
  });

  test("a job without retries is final on its first attempt", () => {
    expect(isFinalAttempt(job(0))).toBe(true);
  });

  test("an unrecoverable error is final regardless of attempts left", () => {
    expect(isFinalAttempt(job(0, 3), new UnrecoverableError("bad input"))).toBe(
      true,
    );
  });
});
