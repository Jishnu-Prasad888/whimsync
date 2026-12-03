# Whimsync — Binary Parser Worker (`apps/extractor`)

Stage 2 of the Whimsync Multi-Stage Document Ingestion Pipeline.

---

## 1. Overview

The `apps/extractor` service is an asynchronous Python worker responsible for converting binary documents (PDF, DOCX, PPTX) into clean, high-fidelity Markdown, normalizing layout, extracting links, and enqueuing the result to the TypeScript Chunker Worker (`CHUNKING_QUEUE`).

### Core Features
1. **Office to PDF Conversion:**
   - Converts `.docx`, `.pptx`, `.xlsx` to normalized PDF via headless LibreOffice (`soffice --headless --convert-to pdf`).
   - Persists normalized PDF as `converted.pdf` in S3 / MinIO for downstream citation alignment.
2. **Tier-Based Parsing Strategy:**
   - **`Balanced`** *(Default)*: Multi-signal complexity analyzer (`text_coverage`, `image_coverage`, `vg_coverage`, `is_garbled`, `full_page_image`). Digital pages are parsed with PyMuPDF4LLM; scanned, garbled, or vector grid table pages are routed to Google Gemini VLM with structured GFM table prompts.
   - **`Balanced` with Router v2** (`PARSE_ROUTER_V2=true`): per-page routing. Each page gets a text engine (PyMuPDF4LLM, or LlamaParse for scanned / garbled / table / figure pages) and zero or more figure crops that Gemini describes in batches; descriptions are appended after the page's text. Falls back to full-page Gemini VLM, then PyMuPDF4LLM. See `src/parsing/router.py`, `crops.py`, `strategies/balanced_v2.py`.
   - **`Max`**: Vision-dominant layout parsing. Dispatches all non-trivial pages to Gemini VLM.
3. **Queue Plumbing:**
   - Consumes `document-parsing` from BullMQ (Redis) using the native Python `bullmq` package.
   - Updates `ingestion_records` status in PostgreSQL (`parsing` -> `chunking`).
   - Produces job to `chunking` queue for Stage 3 (`apps/worker`).

---

## 2. Configuration & Environment Variables

Create `.env` in `apps/extractor` (or rely on the root `.env`):

| Variable | Description | Default |
|---|---|---|
| `REDIS_URL` | Redis URL for BullMQ | `redis://localhost:6379` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` |
| `MINIO_HOST` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |
| `GEMINI_API_KEY` | Gemini API key (for VLM extraction) | Required for VLM |
| `GEMINI_MODEL` | Gemini vision model | `gemini-2.5-flash` |
| `VLM_CONCURRENCY` | Max concurrent VLM image requests | `4` |
| `VLM_MAX_RETRIES` | Max retries on rate limits (429) | `3` |
| `PARSE_ROUTER_V2` | Use the v2 router for the Balanced tier | `false` |
| `PARSE_FIGURE_TEXT_ENGINE` | Text engine for figure-only pages (`llamaparse` / `pymupdf`) | `llamaparse` |
| `PARSE_ROUTE_POLICY` | JSON overrides of the per-reason routing policy | unset |
| `PARSE_MAX_PAID_PAGES` / `PARSE_MAX_CROPS` | Per-document cost guards (0 = off) | `0` |
| `LLAMA_CLOUD_API_KEY` | LlamaParse key; unset disables the LlamaParse lane | unset |
| `LLAMAPARSE_TIER` | LlamaParse tier | `cost_effective` |
| `LLAMAPARSE_DISABLED_SCOPES` | `tenant` or `tenant/namespace` entries never sent to LlamaParse | empty |
| `VLM_BATCH_MAX_CROPS` / `VLM_BATCH_TOKEN_BUDGET` | Figures per Gemini request / image-token budget | `8` / `9000` |
| `VLM_MEDIA_RESOLUTION_RASTER` / `_VECTOR` | Gemini media resolution for photos / diagrams | `medium` / `high` |
| `VLM_FIGURE_BATCH_API` / `VLM_FIGURE_BATCH_WAIT_SECONDS` | Opt-in Gemini Batch API for figures (50% cheaper); max wait before falling back to normal calls | `false` / `600` |
| `CROP_*` | Figure crop filters and compression (see `src/config.py`) | — |

---

## 3. Setup & Running

### Requirements
- Python `>= 3.11`
- `uv` (recommended)
- LibreOffice (for Office document conversions)

### Install Dependencies
```bash
uv sync --extra dev
```

### Run Tests
```bash
uv run pytest
```

### Run Worker
```bash
uv run python -m src.main
```
