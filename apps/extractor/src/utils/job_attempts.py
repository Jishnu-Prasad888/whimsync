from typing import Any

from bullmq import UnrecoverableError


def is_final_attempt(job: Any, err: BaseException | None = None) -> bool:
    """True when BullMQ will not retry `job` after it fails in the current attempt.

    Inside a processor `attemptsMade` counts the attempts that already failed,
    so the current attempt is number `attemptsMade + 1`. Persist terminal state
    (`failed`, `error_message`) only when this is true, so a retry that succeeds
    never inherits a stale failure. Mirrors apps/worker/src/services/jobAttempts.ts.
    """
    if isinstance(err, UnrecoverableError):
        return True
    attempts_made = getattr(job, "attemptsMade", 0) or 0
    attempts = (getattr(job, "opts", None) or {}).get("attempts") or 1
    return attempts_made + 1 >= attempts
