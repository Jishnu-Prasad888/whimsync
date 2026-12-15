"""
LlamaParse lane for parse router v2 (REST API v2).

One upload per document, then one parse job per chunk of routed pages, using
``page_ranges.target_pages`` so only routed pages are billed. Results come back
per page and are mapped by page number.

Failure handling: each HTTP call retries 429 / 5xx / network errors with
backoff. A chunk job that fails twice is retried page by page (cost is per
page, so this costs the same as bisecting and is simpler). Pages that still
fail are reported back so the caller can fall back to the VLM.
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from ..config import settings
from ..utils.logger import get_logger

logger = get_logger("llamaparse_service")

_TERMINAL = {"COMPLETED", "FAILED", "CANCELLED"}
_RETRY_STATUS = {408, 425, 429, 500, 502, 503, 504}
_CHUNK_ATTEMPTS = 2
_MAX_BACKOFF_SECONDS = 60.0


class LlamaParseError(Exception):
    """A LlamaParse call or job that did not produce a result."""


@dataclass
class LlamaParseResult:
    pages: dict[int, str] = field(default_factory=dict)  # 0-indexed page -> markdown
    failed: list[int] = field(default_factory=list)  # 0-indexed pages with no result
    jobs: int = 0
    cached: list[int] = field(default_factory=list)  # pages served from the result cache


def target_pages(pages: list[int]) -> str:
    """0-indexed pages -> LlamaParse 1-based ranges, e.g. [0, 2, 3, 4] -> "1,3-5"."""
    nums = sorted({p + 1 for p in pages})
    parts: list[str] = []
    start = prev = None
    for n in nums:
        if start is None:
            start = prev = n
        elif n == prev + 1:
            prev = n
        else:
            parts.append(str(start) if start == prev else f"{start}-{prev}")
            start = prev = n
    if start is not None:
        parts.append(str(start) if start == prev else f"{start}-{prev}")
    return ",".join(parts)


def scope_allowed(org_id: str | None, workspace_id: str | None, disabled: str) -> bool:
    """False when the org, or the org's workspace, is listed in `disabled`."""
    if not org_id:
        return True
    entries = {e.strip() for e in disabled.split(",") if e.strip()}
    if org_id in entries:
        return False
    return not workspace_id or f"{org_id}/{workspace_id}" not in entries


def _backoff(attempt: int, retry_after: str | None) -> float:
    base = (2**attempt) * 1.5
    if retry_after:
        try:
            base = max(base, float(retry_after))
        except ValueError:
            pass
    return min(base, _MAX_BACKOFF_SECONDS) * (1 + random.uniform(0, 0.25))


class LlamaParseService:
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        tier: str | None = None,
        version: str | None = None,
        concurrency: int | None = None,
        chunk_pages: int | None = None,
        max_retries: int | None = None,
        poll_seconds: float | None = None,
        job_timeout_seconds: float | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.api_key = api_key if api_key is not None else settings.LLAMA_CLOUD_API_KEY
        self.base_url = base_url or settings.LLAMAPARSE_BASE_URL
        self.tier = tier or settings.LLAMAPARSE_TIER
        self.version = version or settings.LLAMAPARSE_VERSION
        self.chunk_pages = max(1, chunk_pages or settings.LLAMAPARSE_CHUNK_PAGES)
        self.max_retries = (
            max_retries if max_retries is not None else settings.LLAMAPARSE_MAX_RETRIES
        )
        self.poll_seconds = (
            poll_seconds if poll_seconds is not None else settings.LLAMAPARSE_POLL_SECONDS
        )
        self.job_timeout_seconds = job_timeout_seconds or settings.LLAMAPARSE_JOB_TIMEOUT_SECONDS
        self._concurrency = max(1, concurrency or settings.LLAMAPARSE_CONCURRENCY)
        self._semaphore: asyncio.Semaphore | None = None
        self._transport = transport

    def is_available(self) -> bool:
        return bool(self.api_key)

    def _jobs_semaphore(self) -> asyncio.Semaphore:
        # Created lazily so it binds to the running event loop.
        if self._semaphore is None:
            self._semaphore = asyncio.Semaphore(self._concurrency)
        return self._semaphore

    # ---- HTTP -----------------------------------------------------------------

    async def _request(self, client: httpx.AsyncClient, method: str, url: str, **kwargs) -> Any:
        for attempt in range(self.max_retries + 1):
            try:
                resp = await client.request(method, url, **kwargs)
            except httpx.TransportError as e:
                if attempt >= self.max_retries:
                    raise LlamaParseError(f"{method} {url}: {e}") from e
                delay = _backoff(attempt, None)
                logger.warning(
                    f"LlamaParse network error on {method} {url}: {e}; retry in {delay:.1f}s"
                )
                await asyncio.sleep(delay)
                continue

            if resp.status_code in _RETRY_STATUS and attempt < self.max_retries:
                delay = _backoff(attempt, resp.headers.get("retry-after"))
                logger.warning(
                    f"LlamaParse {resp.status_code} on {method} {url}; retry in {delay:.1f}s"
                )
                await asyncio.sleep(delay)
                continue
            if resp.status_code >= 400:
                raise LlamaParseError(f"{method} {url}: HTTP {resp.status_code} {resp.text[:300]}")
            try:
                body = resp.json()
            except ValueError as e:
                raise LlamaParseError(f"{method} {url}: response is not JSON") from e
            if not isinstance(body, dict):
                raise LlamaParseError(f"{method} {url}: unexpected response body")
            return body
        raise LlamaParseError(f"{method} {url}: retries exhausted")

    async def _upload(self, client: httpx.AsyncClient, pdf_path: Path) -> str:
        with pdf_path.open("rb") as fh:
            body = await self._request(
                client,
                "POST",
                "/api/v1/beta/files",
                data={"purpose": "parse"},
                files={"file": (pdf_path.name, fh.read(), "application/pdf")},
            )
        file_id = body.get("id")
        if not file_id:
            raise LlamaParseError(f"Upload of {pdf_path.name} returned no file id")
        return file_id

    async def _run_job(
        self, client: httpx.AsyncClient, file_id: str, pages: list[int]
    ) -> dict[int, str]:
        """One parse job over `pages`; returns the pages LlamaParse parsed successfully."""
        config = {
            "file_id": file_id,
            "tier": self.tier,
            "version": self.version,
            "page_ranges": {"target_pages": target_pages(pages)},
            "output_options": {"markdown": {"tables": {"output_tables_as_markdown": True}}},
        }
        async with self._jobs_semaphore():
            created = await self._request(client, "POST", "/api/v2/parse", json=config)
            job_id = created.get("id") or (created.get("job") or {}).get("id")
            if not job_id:
                raise LlamaParseError("Parse job creation returned no job id")

            loop = asyncio.get_running_loop()
            deadline = loop.time() + self.job_timeout_seconds
            while True:
                status_body = await self._request(client, "GET", f"/api/v2/parse/{job_id}")
                job = status_body.get("job") or {}
                status = str(job.get("status", "")).upper()
                if status in _TERMINAL:
                    break
                if loop.time() > deadline:
                    raise LlamaParseError(
                        f"Job {job_id} timed out after {self.job_timeout_seconds}s"
                    )
                await asyncio.sleep(self.poll_seconds)

            if status != "COMPLETED":
                raise LlamaParseError(f"Job {job_id} {status}: {job.get('error_message')}")

            result = await self._request(
                client, "GET", f"/api/v2/parse/{job_id}", params={"expand": "markdown"}
            )

        wanted = set(pages)
        out: dict[int, str] = {}
        for page in (result.get("markdown") or {}).get("pages") or []:
            number = page.get("page_number")
            if not isinstance(number, int) or page.get("success") is False:
                continue
            idx = number - 1
            if idx in wanted:
                out[idx] = page.get("markdown") or ""
        return out

    async def _parse_chunk(
        self, client: httpx.AsyncClient, file_id: str, chunk: list[int], result: LlamaParseResult
    ) -> None:
        missing = list(chunk)
        for attempt in range(_CHUNK_ATTEMPTS):
            try:
                result.jobs += 1
                parsed = await self._run_job(client, file_id, missing)
                result.pages.update(parsed)
                missing = [p for p in missing if p not in parsed]
                if not missing:
                    return
                logger.warning(
                    f"LlamaParse returned no result for pages {[p + 1 for p in missing]}"
                )
            except LlamaParseError as e:
                logger.warning(
                    f"LlamaParse chunk {target_pages(missing)} attempt {attempt + 1} failed: {e}"
                )

        if len(missing) == 1:
            result.failed.extend(missing)
            return

        # Isolate the bad page(s): one job per remaining page.
        async def _single(page: int) -> None:
            try:
                result.jobs += 1
                parsed = await self._run_job(client, file_id, [page])
            except LlamaParseError as e:
                logger.warning(f"LlamaParse page {page + 1} failed: {e}")
                parsed = {}
            if page in parsed:
                result.pages[page] = parsed[page]
            else:
                result.failed.append(page)

        await asyncio.gather(*(_single(p) for p in missing))

    # ---- public ---------------------------------------------------------------

    async def parse_pages(self, pdf_path: Path, pages: list[int]) -> LlamaParseResult:
        """Parse the given 0-indexed pages of `pdf_path`; never raises."""
        result = LlamaParseResult()
        pages = sorted(set(pages))
        if not pages:
            return result
        if not self.is_available():
            result.failed = pages
            return result

        headers = {"Authorization": f"Bearer {self.api_key}", "Accept": "application/json"}
        try:
            async with httpx.AsyncClient(
                base_url=self.base_url,
                headers=headers,
                timeout=httpx.Timeout(120.0, connect=15.0),
                transport=self._transport,
            ) as client:
                file_id = await self._upload(client, pdf_path)
                chunks = [
                    pages[i : i + self.chunk_pages] for i in range(0, len(pages), self.chunk_pages)
                ]
                await asyncio.gather(
                    *(self._parse_chunk(client, file_id, c, result) for c in chunks)
                )
        except LlamaParseError as e:
            logger.error(f"LlamaParse unavailable for {pdf_path.name}: {e}")
            result.failed = [p for p in pages if p not in result.pages]

        result.failed = sorted(set(result.failed) - set(result.pages))
        logger.info(
            f"LlamaParse {pdf_path.name}: {len(result.pages)} pages parsed, "
            f"{len(result.failed)} failed, {result.jobs} jobs"
        )
        return result


llamaparse_service = LlamaParseService()
