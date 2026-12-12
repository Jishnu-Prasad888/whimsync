from __future__ import annotations

import asyncio
import hashlib
import json
import os
import random
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from PIL import Image
from pydantic import TypeAdapter, ValidationError

from ..config import settings
from ..schemas.parsing import FigureDescription, FigureImage
from ..utils.logger import get_logger
from ..utils.rate_limiter import RequestRateLimiter

logger = get_logger("vlm_service")

FULL_PAGE_SCAN_PROMPT = """
<role>You are an expert OCR and document layout parser.</role>
<task>Extract all text from this scanned document page and format it into clean, high-fidelity Markdown.</task>
<instructions>
    <step>Preserve the semantic structure: use appropriate Markdown headings (#, ##, ###).</step>
    <step>Do not include any introductory or conversational remarks (like "Here is the extracted markdown"). Only output the extracted markdown text.</step>
    <step>Maintain reading order accurately.</step>
</instructions>
<CRITICAL_TABLE_RULES>
    <rule>If you detect tabular data (such as financial tables, invoices, grids, or mark sheets), format it strictly as a GitHub-Flavored Markdown table.</rule>
    <rule>Every single table row MUST begin and end with a pipe symbol (|).</rule>
    <rule>The header row MUST be immediately followed by a separator row (e.g., |---|---|---).</rule>
    <rule>Never merge cells in a way that breaks table parsing. Fill empty cells with whitespace or dashes.</rule>
</CRITICAL_TABLE_RULES>
<CRITICAL_DIAGRAM_RULES>
    <rule>If you detect a flowchart, architecture diagram, sequence diagram, state machine or entity-relationship diagram whose nodes and edges are legible, write one sentence on what it shows, then reproduce it as a fenced ```mermaid code block at the top level (never inside a blockquote or list).</rule>
    <rule>Use one of: flowchart TD, flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram. Keep edge directions and labels as drawn.</rule>
    <rule>Give every node a short id and put its label in double quotes, e.g. A["Parse (PDF)"] --> B["Chunk"]. Never use double quotes inside a label.</rule>
    <rule>If the structure is not legible, describe the diagram in prose instead. Never invent nodes or edges.</rule>
</CRITICAL_DIAGRAM_RULES>
<CRITICAL_CHART_RULES>
    <rule>If you detect a chart or graph, put its legible series and values in a GitHub-Flavored Markdown table following the table rules above, followed by a concise bulleted summary of the trends.</rule>
    <rule>Write [illegible] in a cell whose value cannot be read. Never estimate or guess numbers.</rule>
</CRITICAL_CHART_RULES>
"""

DEFAULT_IMAGE_PROMPT = """
<role>You are an expert visual document and chart analyst.</role>
<task>Extract and describe all information from this image into clean, structured Markdown.</task>
<instructions>
    <step>If this is a chart, graph, or plot: extract all data points, axes, labels, values, and trends into a GitHub-Flavored Markdown table, followed by a concise bulleted summary.</step>
    <step>If this is a diagram or flowchart: describe the processes, nodes, steps, and relationships in clean hierarchical Markdown.</step>
    <step>If this image contains text or numbers: transcribe all visible content with high precision.</step>
    <step>Do not include conversational filler (e.g. "Here is the extracted information"). Output directly in Markdown.</step>
</instructions>
"""

FIGURE_BATCH_PROMPT = """
<role>You describe figures cut out of documents so they can be found by search.</role>
<task>Each image below is preceded by its id, page number and any nearby caption.
Return one JSON object per image, using exactly the given id.</task>
<rules>
    <rule>description: 2-4 sentences on what the image shows and why it matters in the document (1 short sentence when mermaid is provided).</rule>
    <rule>kind: one of photo, diagram, chart, screenshot, table, other.</rule>
    <rule>text_in_image: transcribe legible labels and captions verbatim (never guess illegible text; write [illegible] instead). Leave empty when mermaid already captures the labels.</rule>
    <rule>data: a GitHub-Flavored Markdown table for charts and tables (see below); otherwise empty.</rule>
    <rule>mermaid: Mermaid source ONLY for flowcharts, architecture, sequence, state and entity-relationship diagrams (see below); empty for all other figures, illustrations, or chemical schemes.</rule>
    <rule>decorative: true for logos, borders, ornaments and purely decorative art.</rule>
</rules>
<format_by_kind>
    <diagram>Only use mermaid for flowcharts, architecture, sequence, state and entity-relationship diagrams whose nodes and edges are legible. For other diagrams (e.g. chemical reaction schemes, scientific illustrations, anatomical or hardware drawings), leave mermaid empty and just provide description and text_in_image.
    When producing mermaid: write 1 short sentence in description, leave text_in_image empty if the labels are in the diagram, and output Mermaid source without code fences starting with one of flowchart TD, flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram.
    Give every node a short id and put its label in double quotes, e.g. A["Parse (PDF)"] --> B["Chunk"]; never use double quotes inside a label.
    Keep edge directions and labels as drawn. Never invent nodes or edges; leave mermaid empty when the structure is not legible.</diagram>
    <chart>description: what is measured and the main trend.
    data: the legible series and values as a GitHub-Flavored Markdown table with a header row and a |---| separator row, every row starting and ending with |.
    Write [illegible] in a cell that cannot be read; never estimate or guess numbers.</chart>
    <table>Tables shown as images. data: the table as a strict GitHub-Flavored Markdown table, same rules as for charts.</table>
    <photo_or_screenshot>description: a concise description for search. text_in_image: the legible UI text, labels and captions verbatim, with [illegible] for anything unreadable.</photo_or_screenshot>
</format_by_kind>
"""


# Changes whenever the figure prompt text or response schema changes; part of the
# figure cache key.
FIGURE_PROMPT_VERSION = hashlib.sha256(
    (
        FIGURE_BATCH_PROMPT + json.dumps(FigureDescription.model_json_schema(), sort_keys=True)
    ).encode()
).hexdigest()[:12]


class VLMService:
    def __init__(
        self,
        api_key: str | None = None,
        model: str | None = None,
        concurrency: int | None = None,
        delay_seconds: float | None = None,
        max_retries: int | None = None,
        rpm: float | None = None,
    ):
        self.api_key = api_key or settings.GEMINI_API_KEY or os.environ.get("GEMINI_API_KEY")
        self.model = model or settings.GEMINI_MODEL
        self.delay_seconds = (
            delay_seconds if delay_seconds is not None else settings.VLM_DELAY_SECONDS
        )
        self.max_retries = max_retries if max_retries is not None else settings.VLM_MAX_RETRIES
        self._semaphore = asyncio.Semaphore(concurrency or settings.VLM_CONCURRENCY)
        # Calls that ultimately failed and yielded empty Markdown (observable by callers/benchmarks).
        self.failed_calls = 0
        self.rate_limiter = RequestRateLimiter(rpm if rpm is not None else settings.VLM_RPM)
        self._client = None

    def _get_client(self):
        if self._client is None:
            if not self.api_key:
                raise ValueError("GEMINI_API_KEY is not configured. VLM processing is unavailable.")
            from google import genai

            self._client = genai.Client(api_key=self.api_key)
        return self._client

    def is_available(self) -> bool:
        return bool(self.api_key)

    async def process_image(
        self,
        image_path: Path,
        prompt_type: str = "full_page_scan",
        model: str | None = None,
    ) -> str:
        """
        Sends an image to Gemini VLM with concurrency control, pacing delay,
        and automatic exponential backoff on 429 rate limits.
        """
        if not self.is_available():
            logger.warning(
                "VLM is requested but GEMINI_API_KEY is not set. Skipping VLM extraction."
            )
            return ""

        target_model = model or self.model
        prompt = FULL_PAGE_SCAN_PROMPT if prompt_type == "full_page_scan" else DEFAULT_IMAGE_PROMPT

        def _request(client) -> str:
            with Image.open(image_path) as img:
                response = client.models.generate_content(
                    model=target_model,
                    contents=[prompt, img],
                )
                return (response.text or "").strip()

        return await self._generate(image_path.name, _request, model=target_model)

    async def _generate(
        self, label: str, request: Callable[[Any], str], *, model: str | None = None
    ) -> str:
        """
        Run `request(client)` in a worker thread under the concurrency semaphore
        and rate limiter, retrying rate limits and transient overload with
        backoff. Returns "" when the call ultimately fails.
        """
        target_model = model or self.model
        async with self._semaphore:
            for attempt in range(self.max_retries + 1):
                try:
                    waited = await self.rate_limiter.acquire()
                    if waited > 0.05:
                        logger.info(f"VLM rate limiter delayed {label} by {waited:.1f}s")
                    logger.info(
                        f"Submitting {label} to Gemini VLM ({target_model}) [attempt {attempt + 1}]..."
                    )
                    result = await asyncio.to_thread(lambda: request(self._get_client()))
                    logger.info(f"Gemini VLM finished {label} ({len(result)} chars)")

                    # Smooth pacing delay between calls to avoid burst rate limits
                    if self.delay_seconds > 0:
                        await asyncio.sleep(self.delay_seconds)

                    return result

                except Exception as e:
                    err_str = str(e).lower()
                    # Rate limits and transient overload are worth retrying; anything else
                    # (bad key, unknown model, invalid request) will not succeed on retry.
                    is_retryable = any(
                        marker in err_str
                        for marker in (
                            "429",
                            "resource_exhausted",
                            "rate limit",
                            "503",
                            "unavailable",
                            "overloaded",
                        )
                    )

                    backoff = _retry_delay(str(e), attempt) if is_retryable else 0.0
                    if is_retryable and backoff > MAX_RETRY_WAIT_SECONDS:
                        # A multi-minute retryDelay means the quota window (usually the
                        # daily one) is exhausted; waiting it out would stall the caller.
                        self.failed_calls += 1
                        logger.error(
                            f"Gemini quota exhausted for {label}: server asked to wait "
                            f"{backoff:.0f}s (> {MAX_RETRY_WAIT_SECONDS:.0f}s cap); giving up."
                        )
                        return ""
                    if is_retryable and attempt < self.max_retries:
                        logger.warning(
                            f"Gemini VLM transient error on {label}. "
                            f"Backing off for {backoff:.1f}s before retry {attempt + 2}/{self.max_retries + 1}..."
                        )
                        await asyncio.sleep(backoff)
                    else:
                        self.failed_calls += 1
                        logger.error(
                            f"Failed to process {label} with VLM (attempt {attempt + 1}): {e}"
                        )
                        return ""
        return ""

    async def describe_figures(
        self, crops: list[FigureImage], model: str | None = None
    ) -> dict[str, FigureDescription]:
        """
        Describe figure images in batches (several images per request, grouped by
        document, bounded by an image-token budget) with JSON structured output
        keyed by image id. Ids missing from a batch response are retried once as
        single-image requests; images that still fail are left out of the result.
        """
        if not crops or not self.is_available():
            return {}

        target_model = model or self.model
        return await self._describe_interactive(crops, model=target_model)

    async def _describe_interactive(
        self, crops: list[FigureImage], model: str | None = None
    ) -> dict[str, FigureDescription]:
        batches = batch_crops(crops, settings.VLM_BATCH_MAX_CROPS, settings.VLM_BATCH_TOKEN_BUDGET)
        results: dict[str, FigureDescription] = {}
        for batch_result in await asyncio.gather(
            *(self._describe_batch(b, model=model) for b in batches)
        ):
            results.update(batch_result)

        missing = [c for c in crops if c.id not in results]
        if missing and any(len(b) > 1 for b in batches):
            logger.warning(f"VLM batch missed {len(missing)} figures; retrying them one by one")
            retried = await asyncio.gather(
                *(
                    self._describe_batch([c], model=model)
                    for c in missing
                    if not _single(c, batches)
                )
            )
            for r in retried:
                results.update(r)
        return results

    def _figure_request(self, batch: list[FigureImage]) -> tuple[list[Any], Any]:
        """Prompt, per-image context and images for one figure request, plus its config."""
        from google.genai import types

        contents: list[Any] = [FIGURE_BATCH_PROMPT]
        for crop in batch:
            caption = f' Nearby caption: "{crop.caption}"' if crop.caption else ""
            contents.append(f"Image id={crop.id} (page {crop.page_number + 1}).{caption}")
            contents.append(
                types.Part.from_bytes(
                    data=crop.image,
                    mime_type=crop.mime_type,
                    media_resolution=f"MEDIA_RESOLUTION_{media_resolution_for(crop).upper()}",
                )
            )
        config = types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=list[FigureDescription],
        )
        return contents, config

    @staticmethod
    def _parse_figures(
        raw: str, batch: list[FigureImage], label: str
    ) -> dict[str, FigureDescription]:
        if not raw:
            return {}
        try:
            parsed = _FIGURE_LIST.validate_json(raw)
        except ValidationError as e:
            logger.warning(f"VLM returned invalid figure JSON for {label}: {e}")
            return {}
        wanted = {c.id for c in batch}
        return {d.id: d for d in parsed if d.id in wanted}

    async def _describe_batch(
        self, batch: list[FigureImage], model: str | None = None
    ) -> dict[str, FigureDescription]:
        contents, config = self._figure_request(batch)
        target_model = model or self.model

        def _request(client) -> str:
            response = client.models.generate_content(
                model=target_model, contents=contents, config=config
            )
            return (response.text or "").strip()

        label = f"figures {','.join(c.id for c in batch)}"
        return self._parse_figures(
            await self._generate(label, _request, model=target_model), batch, label
        )


# Gemini 3 image cost per media-resolution level (tokens per image, any size).
MEDIA_RESOLUTION_TOKENS = {"low": 280, "medium": 560, "high": 1120, "ultra_high": 2240}


def media_resolution_for(crop: FigureImage) -> str:
    """Configured media resolution for a figure image: raster (photos) vs vector (diagrams)."""
    level = (
        (
            settings.VLM_MEDIA_RESOLUTION_RASTER
            if crop.kind == "raster"
            else settings.VLM_MEDIA_RESOLUTION_VECTOR
        )
        .strip()
        .lower()
    )
    if level not in MEDIA_RESOLUTION_TOKENS:
        raise ValueError(
            f"Unknown media resolution {level!r}; expected one of {sorted(MEDIA_RESOLUTION_TOKENS)}"
        )
    return level


def estimate_image_tokens(crop: FigureImage) -> int:
    """Input tokens Gemini bills for `crop` at its media resolution."""
    return MEDIA_RESOLUTION_TOKENS[media_resolution_for(crop)]


def batch_crops(
    crops: list[FigureImage], max_crops: int, token_budget: int
) -> list[list[FigureImage]]:
    """Group figure images in order into batches of at most `max_crops` and `token_budget`."""
    batches: list[list[FigureImage]] = []
    current: list[FigureImage] = []
    tokens = 0
    for crop in crops:
        cost = estimate_image_tokens(crop)
        if current and (len(current) >= max_crops or tokens + cost > token_budget):
            batches.append(current)
            current, tokens = [], 0
        current.append(crop)
        tokens += cost
    if current:
        batches.append(current)
    return batches


def _single(crop: FigureImage, batches: list[list[FigureImage]]) -> bool:
    """True when `crop` was already sent alone (no point retrying it singly)."""
    return any(len(b) == 1 and b[0].id == crop.id for b in batches)


_FIGURE_LIST = TypeAdapter(list[FigureDescription])


# Longest backoff worth waiting for. Per-minute limits ask for <60s; anything longer
# indicates an exhausted daily quota, which no retry will fix in a useful timeframe.
MAX_RETRY_WAIT_SECONDS = 120.0

_RETRY_DELAY_RE = re.compile(r"retry(?:Delay|_delay)['\"]?\s*[:=]\s*['\"]?(\d+(?:\.\d+)?)s", re.I)


def _retry_delay(error_text: str, attempt: int) -> float:
    """
    Backoff for a rate-limited call: honours the server's `retryDelay` hint when
    present, otherwise exponential (1.5s, 3s, 6s, ...), plus up to 25% jitter so
    concurrent callers don't retry in lockstep.
    """
    base = (2**attempt) * 1.5
    match = _RETRY_DELAY_RE.search(error_text)
    if match:
        base = max(base, float(match.group(1)))
    return base * (1 + random.uniform(0, 0.25))


vlm_service = VLMService()
