import { type Job, UnrecoverableError } from "bullmq";

/**
 * True when BullMQ will not retry `job` after it fails with `err` in the
 * current attempt. Inside a processor, `attemptsMade` counts the attempts that
 * already failed, so the current attempt is number `attemptsMade + 1`.
 * Persist terminal state (`failed`, `error_message`) only when this is true,
 * so a retry that succeeds never inherits a stale failure.
 */
export function isFinalAttempt(
  job: Pick<Job, "attemptsMade" | "opts">,
  err?: unknown,
): boolean {
  if (err instanceof UnrecoverableError) {
    return true;
  }
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}
