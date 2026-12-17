# Whimsync Document Parser — Agent Coding Rules (`apps/extractor`)

Instructions for AI coding agents developing the Python document layout extraction service in `apps/extractor`.
For architectural rationale, strategy details, and environment variables, see [README.md](./README.md).

---

## 1. Commands (Run from `apps/extractor/` or Repository Root)

```bash
# Testing (run from apps/extractor/)
uv run pytest                                             # Run all pytest test suites
uv run pytest tests/test_complexity.py                    # Run a single test file
uv run pytest -k "test_parse_tier"                        # Run tests matching a name pattern

# Linting & Formatting (run from apps/extractor/)
uv run ruff check .                                       # Lint Python code with Ruff
uv run ruff check --fix .                                 # Auto-fix linting issues
uv run ruff format .                                      # Format Python code
```

---

## 2. Toolchain & Environment
- **Runtime:** Python `>= 3.11` managed strictly with **`uv`**.
- **Package Management:** Use `uv add <package>` and `uv sync --extra dev`. Do not introduce `pip` or Poetry.
- **Linting & Formatting:** Use **Ruff** exclusively.

---

## 3. Queue Contract & TypeScript Interoperability
- **BullMQ Integration:** Consumes `document-parsing` and produces jobs to `chunking`.
- **Worker Lifecycle:** Start workers through `run_parser_worker`, which replaces a worker whose job loop ended. BullMQ's `autorun` would leave the process alive without taking jobs.
- **CamelCase Serialization:** All Pydantic job models in `src/schemas/queue_jobs.py` must use `alias_generator=to_camel` and `serialize_by_alias=True` so serialized JSON fields match TypeScript camelCase naming conventions (`orgId`, `workspaceId`, `sourceId`, `ingestionId`, `storageKey`). Every job extends `IngestionJobScope`, whose `storage_prefix` is the ingestion's object storage prefix.
- **Job Options:** Enqueue with `PIPELINE_JOB_OPTIONS`, which mirrors `packages/core/src/queue/constants.ts`. `tests/test_queue_contract.py` compares the job fields, options and queue names with the TypeScript source.
- **Permanent Failures:** Raise `UnparseableDocumentError` (`src/utils/errors.py`) when the document itself is the problem. It skips the remaining retries, and its message is shown as `error_message`, so leave out server paths.
- **Deleted Ingestions:** `mark_parsing` and `update_parsing_complete` return `False` when the row is gone; stop without enqueueing.
- **Database Status Tracking:** Use `db_service.py` to update the `ingestions` row: `mark_parsing(ingestion_id)` when work starts (clears an earlier attempt's `error_message` and `completed_at`), and `mark_failed(ingestion_id, error_message)` only on the job's final attempt (`is_final_attempt` in `src/utils/job_attempts.py`), so BullMQ retries never leave a stale failure. The worker moves it to `chunking` afterwards.

---

## 4. Parsing Pipeline & Memory Management
1. **Office Document Conversion (`services/office_converter.py`):**
   - Invokes headless LibreOffice (`soffice --headless --convert-to pdf`).
   - Blocks, so call it through `asyncio.to_thread` (as with all `storage_service` calls in the consumer): a blocked event loop cannot renew BullMQ job locks. Each conversion uses its own LibreOffice profile.
   - Persists `converted.pdf` to MinIO (`uploads/{orgId}/{workspaceId}/{ingestionId}/converted.pdf`).
   - Immediately `unlink()` temporary raw office files to minimize disk footprint.
2. **Strategy Tiers (`src/parsing/strategies/`):**
   - **`Balanced`** *(Default)*: Multi-signal complexity analyzer (`complexity.py`) + `router.py` routes each page to `PyMuPDF` (`clean`, `vector-table`, `embedded-images`, `sparse-raster`) or `LlamaParse` (`scanned`, `no-text`, `garbled`, `vector-graphic`, `sparse-vector`, `dense-vector-table`), with full-page Gemini VLM fallback. `PyMuPDF` pages run `write_images=True`, and `image_enricher.py` filters/hashes/compresses written images and describes them in VLM batches before inline replacement. Never send an org or workspace listed in `LLAMAPARSE_DISABLED_SCOPES` to LlamaParse.
   - **`Max`:** Vision-dominant layout parsing routing non-trivial pages to Gemini VLM.
3. **VLM Concurrency & Rate Limiting (`services/vlm_service.py`):**
   - Governed by `asyncio.Semaphore(settings.VLM_CONCURRENCY)`.
   - Automatic exponential backoff on temporary failures: 408, 429, 5xx and network errors (`vlm_retry.py`).
   - `process_image` returns `None` when the call failed and `""` when the page is blank. Strategies list pages that have content but could not be read in `metadata["failed_pages"]`; the consumer fails a document that is empty because of them.
   - Prompts live in `vlm_prompts.py`, batching and token budgets in `vlm_batching.py`. Only `gemini_transport.py` may use the google-genai SDK.
   - Pass the model per call (`ParseOptions.vlm_model` overrides a tier's model); never mutate `vlm_service.model`.
4. **Link Injection (`parsing/link_injector.py`):**
   - Extracts link annotations from PDF pages and injects them as Markdown links. Must always be executed as the final step before persisting Markdown.

---

## Review guidelines

- **Event Loop & Worker Loop Safety:** Flag blocking calls (`office_converter`, `storage_service`) inside async handlers not offloaded via `asyncio.to_thread`, and flag starting workers with `autorun` instead of `run_parser_worker`.
- **TS Queue Contract Parity:** Flag edits to `src/schemas/queue_jobs.py` missing `alias_generator=to_camel`/`serialize_by_alias=True`, deviating from `PIPELINE_JOB_OPTIONS`, or breaking parity with `packages/core/src/queue/{jobs,constants}.ts`.
- **Retries, Deletions & Privacy:** Flag marking ingestions `failed` before `is_final_attempt`, enqueueing after `mark_parsing` or `update_parsing_complete` returns `False`, or leaking server filesystem paths in `UnparseableDocumentError`.
- **VLM & LlamaParse Guards:** Flag `google-genai` SDK usage outside `gemini_transport.py`, mutating `vlm_service.model` instead of passing per-call options, skipping `link_injector` as the final parse step, or sending `LLAMAPARSE_DISABLED_SCOPES` to LlamaParse.
