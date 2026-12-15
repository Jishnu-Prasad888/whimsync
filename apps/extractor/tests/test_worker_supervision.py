"""The extractor must keep taking jobs when a BullMQ worker's job loop ends."""

import asyncio

import pytest

from src.consumers import parser_consumer


class FakeWorker:
    """Worker whose job loop ends with `outcome`, or runs until closed if it is None."""

    def __init__(self, outcome=None):
        self.outcome = outcome
        self.started = asyncio.Event()
        self.closed = asyncio.Event()

    async def run(self):
        self.started.set()
        if isinstance(self.outcome, Exception):
            raise self.outcome
        if self.outcome is None:
            await self.closed.wait()

    async def close(self):
        self.closed.set()


@pytest.fixture
def use_workers(monkeypatch):
    def _use(*workers):
        remaining = iter(workers)
        monkeypatch.setattr(parser_consumer, "create_parser_worker", lambda _c: next(remaining))

    monkeypatch.setattr(parser_consumer, "WORKER_RESTART_DELAY_SECONDS", 0.01)
    return _use


async def test_a_worker_whose_job_loop_ended_is_replaced(use_workers):
    failed = FakeWorker(ConnectionError("redis down"))
    returned = FakeWorker("returned")
    healthy = FakeWorker()
    use_workers(failed, returned, healthy)
    stop = asyncio.Event()

    running = asyncio.create_task(parser_consumer.run_parser_worker(stop))
    await asyncio.wait_for(healthy.started.wait(), 2)

    assert failed.closed.is_set() and returned.closed.is_set()
    assert not healthy.closed.is_set()

    stop.set()
    await asyncio.wait_for(running, 2)
    assert healthy.closed.is_set()


async def test_shutdown_does_not_wait_for_the_restart_delay(use_workers, monkeypatch):
    monkeypatch.setattr(parser_consumer, "WORKER_RESTART_DELAY_SECONDS", 60)
    failed = FakeWorker(ConnectionError("redis down"))
    use_workers(failed)
    stop = asyncio.Event()

    running = asyncio.create_task(parser_consumer.run_parser_worker(stop))
    await asyncio.wait_for(failed.closed.wait(), 2)
    stop.set()

    await asyncio.wait_for(running, 2)


async def test_worker_does_not_start_its_own_unsupervised_job_loop():
    worker = parser_consumer.create_parser_worker()
    try:
        assert worker.opts["autorun"] is False
    finally:
        await worker.close()
