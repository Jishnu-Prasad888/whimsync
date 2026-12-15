import asyncio
import traceback
from pathlib import Path
from typing import Any

from bullmq import Job, Queue, UnrecoverableError, Worker
from pydantic import ValidationError

from ..config import settings
from ..parsing.engine import parsing_engine
from ..schemas.parsing import ParsedDocument, ParseOptions, ParseTier
from ..schemas.queue_jobs import (
    PIPELINE_JOB_OPTIONS,
    ChunkingJobData,
    DocumentParsingJobData,
)
from ..services.db_service import db_service
from ..services.llamaparse_service import scope_allowed
from ..services.office_converter import office_converter
from ..services.storage_service import storage_service
from ..utils.errors import UnparseableDocumentError
from ..utils.job_attempts import is_final_attempt
from ..utils.logger import get_logger
from ..utils.temp_manager import TempDirectoryManager

logger = get_logger("parser_consumer")

OFFICE_EXTENSIONS = {".docx", ".pptx", ".xlsx"}
PDF_EXTENSIONS = {".pdf"}

# Pause before a worker whose job loop ended is replaced
WORKER_RESTART_DELAY_SECONDS = 5.0


async def process_parsing_job(job: Job, token: str | None = None) -> None:
    """
    BullMQ worker job processor for Stage 2 binary document parsing.
    Flow: Office to PDF (if office) -> Tier-based PDF parse -> Link injection -> S3 upload -> Handoff to Chunking.
    """
    logger.info(f"Received job {job.id} on queue '{settings.DOCUMENT_PARSING_QUEUE}'")

    try:
        data = DocumentParsingJobData.model_validate(job.data)
    except ValidationError as e:
        logger.error(f"Invalid job payload on job {job.id}: {e}")
        raise UnrecoverableError("Invalid document parsing job payload") from e

    ingestion_id = data.ingestion_id
    logger.info(
        f"Processing ingestion={ingestion_id} file={data.file_name} "
        f"ext={data.file_extension} tier={data.tier} org={data.org_id} "
        f"workspace={data.workspace_id}"
    )

    # A database error is not proof that the ingestion is gone: carry on and let the
    # writes at the end decide.
    try:
        exists = await db_service.mark_parsing(ingestion_id)
    except Exception as e:
        logger.warning(f"Failed to update status to 'parsing' in database: {e}")
        exists = True
    if not exists:
        logger.info(f"Ingestion {ingestion_id} was deleted before parsing; skipping job {job.id}")
        return

    try:
        await _parse_and_hand_off(data)
    except Exception as e:
        logger.error(
            f"Stage 2 parsing failed for ingestion {ingestion_id}: {e}\n{traceback.format_exc()}"
        )
        # Retries keep the ingestion in flight; only the last attempt fails it
        if not is_final_attempt(job, e):
            raise
        try:
            await db_service.mark_failed(ingestion_id, str(e) or type(e).__name__)
        except Exception as db_err:
            logger.error(f"Failed to set status to 'failed' in DB: {db_err}")
        raise


async def _parse_and_hand_off(data: DocumentParsingJobData) -> None:
    """Parses one document, stores its artifacts and enqueues it for chunking."""
    ingestion_id = data.ingestion_id
    with TempDirectoryManager(prefix=f"whimsync_{ingestion_id}_") as temp_dir:
        pdf_path, converted_pdf_key = await _fetch_pdf(data, temp_dir)

        parsed_doc = await parsing_engine.parse(
            pdf_path=pdf_path,
            work_dir=temp_dir,
            tier=data.tier or ParseTier.BALANCED,
            options=ParseOptions(
                allow_llamaparse=scope_allowed(
                    data.org_id, data.workspace_id, settings.LLAMAPARSE_DISABLED_SCOPES
                ),
                cache_prefix=data.storage_prefix,
            ),
        )
        _require_content(parsed_doc)

        markdown_key = f"{data.storage_prefix}/document.md"
        await asyncio.to_thread(
            storage_service.upload_bytes,
            data=parsed_doc.markdown.encode("utf-8"),
            storage_key=markdown_key,
            content_type="text/markdown; charset=utf-8",
        )

    # Before the Markdown key: once that is set, the API's parse cache may reuse this
    # parse, and it relies on `failed_pages` to reject an incomplete one.
    await _store_parse_metadata(ingestion_id, parsed_doc.metadata)
    stored = await db_service.update_parsing_complete(
        ingestion_id=ingestion_id,
        markdown_storage_key=markdown_key,
        converted_pdf_storage_key=converted_pdf_key,
    )
    if not stored:
        # The storage sweep removes the artifacts written above
        logger.info(f"Ingestion {ingestion_id} was deleted during parsing; not chunking it")
        return

    await _enqueue_chunking(data, markdown_key, converted_pdf_key or data.storage_key)
    logger.info(f"Stage 2 parsing completed successfully for ingestion {ingestion_id}")


async def _fetch_pdf(data: DocumentParsingJobData, temp_dir: Path) -> tuple[Path, str | None]:
    """
    Downloads the raw file, converting Office documents. Returns the local PDF and,
    if it was converted, the storage key of the converted PDF.
    """
    ext = data.file_extension.lower()
    if ext not in OFFICE_EXTENSIONS | PDF_EXTENSIONS:
        raise UnparseableDocumentError(f"Unsupported binary document extension: '{ext}'")

    # Blocking I/O runs in threads: a blocked event loop cannot renew job locks, and
    # BullMQ would hand the jobs to another worker.
    raw_file = temp_dir / f"raw{ext}"
    await asyncio.to_thread(storage_service.download_file, data.storage_key, raw_file)
    if ext in PDF_EXTENSIONS:
        return raw_file, None

    pdf_path = await asyncio.to_thread(
        office_converter.convert_to_pdf, raw_file, out_dir=temp_dir / "converted"
    )
    # Immediately delete raw office document to minimize disk footprint
    raw_file.unlink(missing_ok=True)

    converted_pdf_key = f"{data.storage_prefix}/converted.pdf"
    await asyncio.to_thread(
        storage_service.upload_file, pdf_path, converted_pdf_key, content_type="application/pdf"
    )
    return pdf_path, converted_pdf_key


def _require_content(parsed_doc: ParsedDocument) -> None:
    """
    Fails a document that came out empty because its pages could not be read. Without
    this it would complete with no chunks, and the loss would go unnoticed. A document
    that really is blank has no failed pages and passes.
    """
    failed_pages = parsed_doc.metadata.get("failed_pages") or []
    if failed_pages and not parsed_doc.markdown.strip():
        raise RuntimeError(
            f"No text could be extracted: {len(failed_pages)} of {parsed_doc.total_pages} "
            "pages need OCR, and the OCR services failed or are unavailable."
        )


async def _store_parse_metadata(ingestion_id: str, metadata: dict[str, Any]) -> None:
    """
    Stores parser usage and cost-guard flags. Best effort: a missing column (migration
    not applied yet) must not fail an otherwise good parse.
    """
    try:
        await db_service.update_parse_metadata(ingestion_id, metadata)
    except Exception as e:
        logger.warning(f"Failed to store parse metadata for {ingestion_id}: {e}")

    degraded_pages = metadata.get("cost_guard_degraded_pages") or []
    skipped_images = metadata.get("cost_guard_skipped_images") or []
    if degraded_pages or skipped_images:
        logger.warning(
            f"Ingestion {ingestion_id} hit a parse cost guard: "
            f"{len(degraded_pages)} pages degraded, {len(skipped_images)} figures skipped"
        )


async def _enqueue_chunking(
    data: DocumentParsingJobData, markdown_key: str, pdf_storage_key: str
) -> None:
    """Hands the parsed Markdown over to CHUNKING_QUEUE."""
    payload = ChunkingJobData(
        org_id=data.org_id,
        workspace_id=data.workspace_id,
        source_id=data.source_id,
        ingestion_id=data.ingestion_id,
        source_type="text_file",
        storage_key=markdown_key,
        pdf_storage_key=pdf_storage_key,
        file_name=f"{Path(data.file_name).stem}.md",
        file_extension=".md",
    )
    chunking_queue = Queue(settings.CHUNKING_QUEUE, {"connection": settings.REDIS_URL})
    try:
        await chunking_queue.add(
            "chunk",
            payload.model_dump(by_alias=True, exclude_none=True),
            PIPELINE_JOB_OPTIONS,
        )
        logger.info(
            f"Successfully enqueued ingestion {data.ingestion_id} to '{settings.CHUNKING_QUEUE}'"
        )
    finally:
        await chunking_queue.close()


def create_parser_worker(concurrency: int = 2) -> Worker:
    """
    Creates a BullMQ Worker for DOCUMENT_PARSING_QUEUE. It takes no jobs until its
    `run()` is awaited: see `run_parser_worker`.
    """
    logger.info(
        f"Initializing BullMQ Worker on queue '{settings.DOCUMENT_PARSING_QUEUE}' "
        f"with concurrency={concurrency}"
    )
    worker = Worker(
        settings.DOCUMENT_PARSING_QUEUE,
        process_parsing_job,
        {
            "connection": settings.REDIS_URL,
            "concurrency": concurrency,
            "autorun": False,
        },
    )

    worker.on(
        "completed",
        lambda job, result: logger.info(
            f"Job {job.id if job else 'unknown'} completed successfully"
        ),
    )
    worker.on(
        "failed",
        lambda job, err: logger.error(f"Job {job.id if job else 'unknown'} failed: {err}"),
    )
    worker.on(
        "error",
        lambda err: logger.error(f"BullMQ Worker connection/runtime error: {err}"),
    )

    return worker


async def run_parser_worker(stop: asyncio.Event, concurrency: int = 2) -> None:
    """
    Processes parsing jobs until `stop` is set, then waits for the active ones.

    BullMQ ends a worker's job loop for good on some errors, e.g. when Redis stays
    unreachable for minutes at startup. The process would live on without taking jobs,
    so the worker is replaced. It cannot be reused: its lock renewal stays off.
    """
    while not stop.is_set():
        worker = create_parser_worker(concurrency)
        job_loop = asyncio.create_task(worker.run())
        stopping = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait({job_loop, stopping}, return_when=asyncio.FIRST_COMPLETED)
            if not stop.is_set():
                reason = job_loop.exception() or "it returned unexpectedly"
                logger.error(
                    f"Worker job loop ended ({reason}); "
                    f"starting a new worker in {WORKER_RESTART_DELAY_SECONDS:g}s"
                )
        finally:
            await worker.close()
            job_loop.cancel()
            stopping.cancel()
            await asyncio.gather(job_loop, stopping, return_exceptions=True)

        try:
            await asyncio.wait_for(stop.wait(), WORKER_RESTART_DELAY_SECONDS)
        except TimeoutError:
            pass
