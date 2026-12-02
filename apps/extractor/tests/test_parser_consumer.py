from types import SimpleNamespace

import pytest

from src.config import settings
from src.consumers import parser_consumer
from src.schemas.parsing import ParsedDocument, ParseTier


class FakeQueue:
    added: list[tuple[str, dict]] = []

    def __init__(self, *_args, **_kwargs):
        pass

    async def add(self, name, data):
        FakeQueue.added.append((name, data))

    async def close(self):
        pass


@pytest.fixture
def env(monkeypatch):
    """Consumer with storage, DB, queue and parsing engine replaced by fakes."""
    state = SimpleNamespace(options=None, metadata_writes=[], statuses=[], metadata_error=None)
    FakeQueue.added = []

    def download_file(key, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"%PDF-1.7")
        return dest

    async def parse(pdf_path, work_dir, tier, options=None):
        state.options = options
        return ParsedDocument(
            markdown="# Parsed",
            total_pages=1,
            tier_used=ParseTier.BALANCED,
            metadata={"strategy": "router_v2", "cost_guard_degraded_pages": [3]},
        )

    async def update_status(ingestion_id, status):
        state.statuses.append(status)

    async def update_parsing_complete(**_kwargs):
        pass

    async def update_parse_metadata(ingestion_id, metadata):
        if state.metadata_error:
            raise state.metadata_error
        state.metadata_writes.append((ingestion_id, metadata))

    monkeypatch.setattr(parser_consumer.storage_service, "download_file", download_file)
    monkeypatch.setattr(parser_consumer.storage_service, "upload_bytes", lambda *a, **k: "key")
    monkeypatch.setattr(parser_consumer.parsing_engine, "parse", parse)
    monkeypatch.setattr(parser_consumer.db_service, "update_status", update_status)
    monkeypatch.setattr(
        parser_consumer.db_service, "update_parsing_complete", update_parsing_complete
    )
    monkeypatch.setattr(parser_consumer.db_service, "update_parse_metadata", update_parse_metadata)
    monkeypatch.setattr(parser_consumer, "Queue", FakeQueue)
    monkeypatch.setattr(settings, "LLAMAPARSE_DISABLED_SCOPES", "")
    return state


def _job(tenant="t1", namespace="default"):
    return SimpleNamespace(
        id="job-1",
        data={
            "ingestionId": "ing-1",
            "storageKey": f"uploads/{tenant}/{namespace}/ing-1/raw.pdf",
            "fileName": "report.pdf",
            "fileExtension": ".pdf",
            "tenantId": tenant,
            "namespace": namespace,
            "userId": "u1",
            "tier": "balanced",
        },
    )


async def test_consumer_passes_parse_options_and_stores_metadata(env):
    await parser_consumer.process_parsing_job(_job())

    assert env.options.allow_llamaparse is True
    assert env.options.cache_prefix == "uploads/t1/default/ing-1"
    assert env.metadata_writes == [
        ("ing-1", {"strategy": "router_v2", "cost_guard_degraded_pages": [3]})
    ]
    assert FakeQueue.added and FakeQueue.added[0][0] == "chunk"


async def test_opted_out_scope_disables_llamaparse(env, monkeypatch):
    monkeypatch.setattr(settings, "LLAMAPARSE_DISABLED_SCOPES", "t1/private")

    await parser_consumer.process_parsing_job(_job(namespace="private"))

    assert env.options.allow_llamaparse is False


async def test_metadata_write_failure_does_not_fail_the_job(env):
    env.metadata_error = RuntimeError('column "parse_metadata" does not exist')

    await parser_consumer.process_parsing_job(_job())

    assert "failed" not in env.statuses
    assert FakeQueue.added  # still handed off to chunking
