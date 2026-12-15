import asyncio
import time
from types import SimpleNamespace

import pytest
from bullmq import UnrecoverableError

from src.config import settings
from src.consumers import parser_consumer
from src.schemas.parsing import ParsedDocument, ParseTier
from src.schemas.queue_jobs import PIPELINE_JOB_OPTIONS
from src.utils.errors import UnparseableDocumentError


class FakeQueue:
    added: list[tuple[str, dict, dict]] = []

    def __init__(self, *_args, **_kwargs):
        pass

    async def add(self, name, data, opts=None):
        FakeQueue.added.append((name, data, opts or {}))

    async def close(self):
        pass


@pytest.fixture
def env(monkeypatch):
    """Consumer with storage, DB, queue and parsing engine replaced by fakes."""
    state = SimpleNamespace(
        options=None,
        metadata_writes=[],
        statuses=[],
        metadata_error=None,
        error_message=None,
        exists_before=True,
        exists_after=True,
        markdown="# Parsed",
        metadata={"strategy": "router_v2", "cost_guard_degraded_pages": [3]},
        uploads=[],
    )
    FakeQueue.added = []

    def download_file(key, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"%PDF-1.7")
        return dest

    def upload_bytes(data, storage_key, content_type=None):
        state.uploads.append(storage_key)
        return storage_key

    async def parse(pdf_path, work_dir, tier, options=None):
        state.options = options
        return ParsedDocument(
            markdown=state.markdown,
            total_pages=1,
            tier_used=ParseTier.BALANCED,
            metadata=state.metadata,
        )

    async def mark_parsing(ingestion_id):
        state.statuses.append("parsing")
        return state.exists_before

    async def mark_failed(ingestion_id, error_message):
        state.statuses.append("failed")
        state.error_message = error_message

    async def update_parsing_complete(**_kwargs):
        state.metadata_stored_first = bool(state.metadata_writes)
        return state.exists_after

    async def update_parse_metadata(ingestion_id, metadata):
        if state.metadata_error:
            raise state.metadata_error
        state.metadata_writes.append((ingestion_id, metadata))

    monkeypatch.setattr(parser_consumer.storage_service, "download_file", download_file)
    monkeypatch.setattr(parser_consumer.storage_service, "upload_bytes", upload_bytes)
    monkeypatch.setattr(parser_consumer.parsing_engine, "parse", parse)
    monkeypatch.setattr(parser_consumer.db_service, "mark_parsing", mark_parsing)
    monkeypatch.setattr(parser_consumer.db_service, "mark_failed", mark_failed)
    monkeypatch.setattr(
        parser_consumer.db_service, "update_parsing_complete", update_parsing_complete
    )
    monkeypatch.setattr(parser_consumer.db_service, "update_parse_metadata", update_parse_metadata)
    monkeypatch.setattr(parser_consumer, "Queue", FakeQueue)
    monkeypatch.setattr(settings, "LLAMAPARSE_DISABLED_SCOPES", "")
    return state


def _job(org="o1", workspace="w1", attempts_made=0, attempts=1):
    return SimpleNamespace(
        id="job-1",
        attemptsMade=attempts_made,
        opts={"attempts": attempts},
        data={
            "orgId": org,
            "workspaceId": workspace,
            "sourceId": "src-1",
            "ingestionId": "ing-1",
            "storageKey": f"uploads/{org}/{workspace}/ing-1/raw.pdf",
            "fileName": "report.pdf",
            "fileExtension": ".pdf",
            "tier": "balanced",
        },
    )


async def test_consumer_passes_parse_options_and_stores_metadata(env):
    await parser_consumer.process_parsing_job(_job())

    assert env.options.allow_llamaparse is True
    assert env.options.cache_prefix == "uploads/o1/w1/ing-1"
    assert env.metadata_writes == [
        ("ing-1", {"strategy": "router_v2", "cost_guard_degraded_pages": [3]})
    ]
    assert FakeQueue.added and FakeQueue.added[0][0] == "chunk"
    handoff = FakeQueue.added[0][1]
    assert handoff["orgId"] == "o1"
    assert handoff["workspaceId"] == "w1"
    assert handoff["sourceId"] == "src-1"
    assert handoff["storageKey"] == "uploads/o1/w1/ing-1/document.md"


async def test_opted_out_scope_disables_llamaparse(env, monkeypatch):
    monkeypatch.setattr(settings, "LLAMAPARSE_DISABLED_SCOPES", "o1/private")

    await parser_consumer.process_parsing_job(_job(workspace="private"))

    assert env.options.allow_llamaparse is False


async def test_metadata_write_failure_does_not_fail_the_job(env):
    env.metadata_error = RuntimeError('column "parse_metadata" does not exist')

    await parser_consumer.process_parsing_job(_job())

    assert "failed" not in env.statuses
    assert FakeQueue.added  # still handed off to chunking


async def test_parse_failure_records_error_message(env, monkeypatch):
    async def failing_parse(*_args, **_kwargs):
        raise RuntimeError("layout engine crashed")

    monkeypatch.setattr(parser_consumer.parsing_engine, "parse", failing_parse)

    with pytest.raises(RuntimeError):
        await parser_consumer.process_parsing_job(_job())

    assert env.statuses[-1] == "failed"
    assert env.error_message == "layout engine crashed"
    assert not FakeQueue.added


async def test_retried_failure_leaves_the_ingestion_in_flight(env, monkeypatch):
    async def failing_parse(*_args, **_kwargs):
        raise RuntimeError("temporary outage")

    monkeypatch.setattr(parser_consumer.parsing_engine, "parse", failing_parse)

    with pytest.raises(RuntimeError):
        await parser_consumer.process_parsing_job(_job(attempts_made=0, attempts=3))

    assert "failed" not in env.statuses
    assert env.error_message is None

    with pytest.raises(RuntimeError):
        await parser_consumer.process_parsing_job(_job(attempts_made=2, attempts=3))

    assert env.statuses[-1] == "failed"
    assert env.error_message == "temporary outage"


async def test_handoff_uses_the_shared_retry_settings(env):
    await parser_consumer.process_parsing_job(_job())

    assert FakeQueue.added[0][2] == PIPELINE_JOB_OPTIONS


async def test_deleted_ingestion_is_not_parsed(env):
    env.exists_before = False

    await parser_consumer.process_parsing_job(_job())

    assert env.options is None, "the parsing engine must not run"
    assert env.uploads == []
    assert not FakeQueue.added


async def test_ingestion_deleted_during_parsing_is_not_chunked(env):
    env.exists_after = False

    await parser_consumer.process_parsing_job(_job())

    assert not FakeQueue.added
    assert "failed" not in env.statuses


async def test_database_error_is_not_treated_as_a_deleted_ingestion(env, monkeypatch):
    async def mark_parsing(_ingestion_id):
        raise ConnectionError("database restarting")

    monkeypatch.setattr(parser_consumer.db_service, "mark_parsing", mark_parsing)

    await parser_consumer.process_parsing_job(_job())

    assert FakeQueue.added


async def test_unparseable_document_fails_on_the_first_attempt(env, monkeypatch):
    async def parse(*_args, **_kwargs):
        raise UnparseableDocumentError("The document is password-protected.")

    monkeypatch.setattr(parser_consumer.parsing_engine, "parse", parse)

    with pytest.raises(UnrecoverableError):
        await parser_consumer.process_parsing_job(_job(attempts_made=0, attempts=3))

    assert env.statuses[-1] == "failed"
    assert env.error_message == "The document is password-protected."


async def test_unsupported_extension_fails_without_a_download(env, monkeypatch):
    def download_file(*_args):
        raise AssertionError("must not download")

    monkeypatch.setattr(parser_consumer.storage_service, "download_file", download_file)
    job = _job(attempts=3)
    job.data["fileExtension"] = ".odt"

    with pytest.raises(UnrecoverableError, match=".odt"):
        await parser_consumer.process_parsing_job(job)

    assert env.statuses[-1] == "failed"


async def test_invalid_payload_is_not_retried(env):
    job = _job(attempts=3)
    del job.data["storageKey"]

    with pytest.raises(UnrecoverableError):
        await parser_consumer.process_parsing_job(job)

    assert env.statuses == []


async def test_document_with_only_failed_pages_is_retried_then_failed(env):
    env.markdown = ""
    env.metadata = {"failed_pages": [0]}

    with pytest.raises(RuntimeError) as retried:
        await parser_consumer.process_parsing_job(_job(attempts_made=0, attempts=3))
    assert not isinstance(retried.value, UnrecoverableError)
    assert "failed" not in env.statuses

    with pytest.raises(RuntimeError):
        await parser_consumer.process_parsing_job(_job(attempts_made=2, attempts=3))
    assert env.statuses[-1] == "failed"
    assert "OCR" in env.error_message
    assert env.uploads == []
    assert not FakeQueue.added


async def test_blank_document_still_completes(env):
    env.markdown = ""
    env.metadata = {"failed_pages": []}

    await parser_consumer.process_parsing_job(_job())

    assert FakeQueue.added


async def test_office_conversion_does_not_block_the_event_loop(env, monkeypatch):
    """BullMQ renews job locks on the event loop, so it has to keep running."""
    heartbeats_during_conversion = []
    beats = 0

    def convert_to_pdf(raw_file, out_dir):
        before = beats
        time.sleep(0.3)
        heartbeats_during_conversion.append(beats - before)
        return raw_file

    async def heartbeat():
        nonlocal beats
        while True:
            beats += 1
            await asyncio.sleep(0.01)

    monkeypatch.setattr(parser_consumer.office_converter, "convert_to_pdf", convert_to_pdf)
    monkeypatch.setattr(parser_consumer.storage_service, "upload_file", lambda *a, **k: "key")
    job = _job()
    job.data["fileExtension"] = ".docx"

    task = asyncio.create_task(heartbeat())
    await parser_consumer.process_parsing_job(job)
    task.cancel()

    assert heartbeats_during_conversion[0] > 5
    assert FakeQueue.added[0][1]["pdfStorageKey"] == "uploads/o1/w1/ing-1/converted.pdf"


async def test_parse_metadata_is_stored_before_the_markdown_key(env):
    env.metadata = {"failed_pages": [1]}

    await parser_consumer.process_parsing_job(_job())

    assert env.metadata_stored_first
