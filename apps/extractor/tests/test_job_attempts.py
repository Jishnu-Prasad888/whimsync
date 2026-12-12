from types import SimpleNamespace

from bullmq import UnrecoverableError

from src.utils.job_attempts import is_final_attempt


def _job(attempts_made, attempts=None):
    return SimpleNamespace(attemptsMade=attempts_made, opts={"attempts": attempts})


def test_earlier_attempts_are_not_final():
    assert is_final_attempt(_job(0, 3)) is False
    assert is_final_attempt(_job(1, 3)) is False


def test_last_attempt_is_final():
    assert is_final_attempt(_job(2, 3)) is True


def test_job_without_retries_is_final():
    assert is_final_attempt(_job(0)) is True
    assert is_final_attempt(SimpleNamespace()) is True


def test_unrecoverable_error_is_final():
    assert is_final_attempt(_job(0, 3), UnrecoverableError("bad input")) is True
