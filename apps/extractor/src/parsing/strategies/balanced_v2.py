"""
Balanced tier, parse router v2 (enabled with PARSE_ROUTER_V2).

Each page gets a text engine (pymupdf or LlamaParse) and zero or more figure
crops for the VLM (see router.py and crops.py). The lanes run in parallel and
are merged back in page order into one Markdown document: each page's text,
then a block per figure. Link injection stays the last step per page.

Fallbacks keep today's behaviour as the floor: LlamaParse unavailable or
failing for a page -> full-page VLM -> digital extraction.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from pathlib import Path

import pymupdf
import pymupdf4llm

from ...config import settings
from ...schemas.parsing import FigureDescription, ParsedDocument, ParseOptions, ParseTier
from ...services.llamaparse_service import LlamaParseResult, llamaparse_service
from ...services.storage_service import storage_service
from ...services.vlm_service import (
    FIGURE_PROMPT_VERSION,
    estimate_image_tokens,
    media_resolution_for,
    vlm_service,
)
from ...utils.logger import get_logger
from ..complexity import analyze_page_complexity
from ..crops import Crop, CropContext, extract_crops, redact_figure_labels
from ..link_injector import inject_links_inline
from ..router import PagePlan, TextEngine, load_reason_policy, parse_text_engine, plan_page
from .base import BaseParsingStrategy

logger = get_logger("balanced_v2_strategy")

# Same sanity check as Balanced v1: digital output far shorter than the
# in-clip text layer means extraction failed, so the page is re-routed.
_MIN_DIGITAL_TEXT_RATIO = 0.25
_MIN_TEXT_LENGTH_FOR_RATIO_CHECK = 40
# A scanned page whose LlamaParse text is shorter than this is probably a
# photo-only page: it also gets a full-page VLM pass.
_MIN_SCANNED_TEXT_CHARS = 30
_MARGINS = (0, 50, 0, 50)
_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")


_TABLE_SEP_CELL_RE = re.compile(r"^\s*:?-+:?\s*$")


def _compact_table_row(line: str) -> str:
    """
    LlamaParse pads every table cell with spaces (and separator cells with
    dashes) to align columns, which can double the page's size. Collapse each
    cell to its trimmed content; separator cells become `---`, keeping any
    `:` alignment markers.
    """
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    if all(_TABLE_SEP_CELL_RE.match(c) for c in cells):
        # Separator row only: a lone "-" in a data row means "no value".
        cells = [
            (":" if c.startswith(":") else "")
            + "---"
            + (":" if c.endswith(":") and len(c) > 1 else "")
            for c in cells
        ]
    return "| " + " | ".join(cells) + " |"


def _clean_llamaparse(md: str) -> str:
    """
    Drop Markdown image references (LlamaParse placeholders; figures come from
    crops) and remove the column-alignment padding from table rows. Lines in
    fenced code blocks are left alone.
    """
    lines = []
    fenced = False
    for line in _MD_IMAGE_RE.sub("", md).splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        elif not fenced and line.lstrip().startswith("|") and line.rstrip().endswith("|"):
            line = _compact_table_row(line)
        lines.append(line)
    return "\n".join(lines).strip()


def _extract_digital(doc: pymupdf.Document, pages: list[int]) -> dict[int, str]:
    if not pages:
        return {}
    chunks = pymupdf4llm.to_markdown(
        doc,
        page_chunks=True,
        pages=pages,
        write_images=False,
        margins=_MARGINS,
    )
    out: dict[int, str] = {}
    if len(chunks) == len(pages):
        for page_idx, chunk in zip(pages, chunks):
            out[page_idx] = chunk.get("text", "")
    else:
        for chunk in chunks:
            page_no = (chunk.get("metadata") or {}).get("page")
            if page_no is not None:
                out[int(page_no) - 1] = chunk.get("text", "")
    return out


def format_figure(crop: Crop, desc: FigureDescription) -> str:
    """One figure as Markdown: header line, description, transcribed text, chart data."""
    header = f"**Figure ({desc.kind or crop.kind}), page {crop.page_number + 1}**"
    if crop.caption:
        header += f": {crop.caption}"
    parts = [header, desc.description.strip()]
    if desc.text_in_image.strip():
        parts.append(f"Text in image: {desc.text_in_image.strip()}")
    if desc.data.strip():
        parts.append(f"Data: {desc.data.strip()}")
    return "\n\n".join(p for p in parts if p)


class BalancedV2ParsingStrategy(BaseParsingStrategy):
    async def parse(
        self,
        doc: pymupdf.Document,
        pdf_path: Path,
        work_dir: Path,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        options = options or ParseOptions()
        total_pages = len(doc)
        figure_engine = parse_text_engine(settings.PARSE_FIGURE_TEXT_ENGINE)
        policy = load_reason_policy(settings.PARSE_ROUTE_POLICY)
        logger.info(f"[BalancedV2] Planning {total_pages} pages for {pdf_path.name}")

        # 1. Classify and plan every page, then cut figure crops.
        complexities = [analyze_page_complexity(doc[i], page_number=i) for i in range(total_pages)]
        plans: list[PagePlan] = [plan_page(c, figure_engine, policy) for c in complexities]
        crop_ctx = CropContext.for_document(doc)

        def _cut_crops() -> None:
            for plan in plans:
                plan.crops = extract_crops(doc[plan.page_number], plan, crop_ctx)

        await asyncio.to_thread(_cut_crops)

        # 2. Resolve text lanes. LlamaParse off/unavailable -> today's routing.
        use_llamaparse = options.allow_llamaparse and llamaparse_service.is_available()
        can_vlm = vlm_service.is_available()
        lp_pages: list[int] = []
        vlm_pages: list[int] = []
        digital_pages: list[int] = []
        for plan in plans:
            i = plan.page_number
            if plan.text_engine == TextEngine.NONE:
                continue
            if plan.text_engine == TextEngine.LLAMAPARSE:
                if use_llamaparse:
                    lp_pages.append(i)
                elif can_vlm:
                    vlm_pages.append(i)
                else:
                    digital_pages.append(i)
            else:
                digital_pages.append(i)

        # 3. Cost guards: paid pages and described crops past their caps.
        degraded_pages: list[int] = []
        paid = sorted(lp_pages + vlm_pages)
        if settings.PARSE_MAX_PAID_PAGES > 0 and len(paid) > settings.PARSE_MAX_PAID_PAGES:
            degraded_pages = paid[settings.PARSE_MAX_PAID_PAGES :]
            degraded = set(degraded_pages)
            lp_pages = [p for p in lp_pages if p not in degraded]
            vlm_pages = [p for p in vlm_pages if p not in degraded]
            digital_pages = sorted(digital_pages + degraded_pages)
            logger.warning(
                f"[BalancedV2] Cost guard: {len(degraded_pages)} pages of {pdf_path.name} "
                f"extracted digitally instead (cap {settings.PARSE_MAX_PAID_PAGES} paid pages)"
            )

        all_crops = [c for plan in plans for c in plan.crops]
        to_describe = [c for c in all_crops if c.image and c.duplicate_of is None]
        skipped_crops: list[str] = []
        if 0 < settings.PARSE_MAX_CROPS < len(to_describe):
            skipped_crops = [c.id for c in to_describe[settings.PARSE_MAX_CROPS :]]
            to_describe = to_describe[: settings.PARSE_MAX_CROPS]
            logger.warning(
                f"[BalancedV2] Cost guard: {len(skipped_crops)} figures of {pdf_path.name} "
                f"not described (cap {settings.PARSE_MAX_CROPS})"
            )

        # 4. Digital lane, on a copy with vector-figure labels redacted.
        text_doc = pymupdf.open("pdf", doc.tobytes())
        try:
            for i in digital_pages:
                redact_figure_labels(text_doc[i], plans[i].crops)
            digital_text = await asyncio.to_thread(_extract_digital, text_doc, digital_pages)

            # Short-output check: re-route pages whose digital extraction failed.
            degraded = set(degraded_pages)
            for i in list(digital_pages):
                if i in degraded or complexities[i].text_length < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                    continue
                page = text_doc[i]
                expected = len(page.get_text(clip=page.rect + (0, 50, 0, -50)).strip())
                if expected < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                    continue
                got = len(digital_text.get(i, "").strip())
                if got >= _MIN_DIGITAL_TEXT_RATIO * expected:
                    continue
                target = lp_pages if use_llamaparse else vlm_pages if can_vlm else None
                if target is None:
                    continue
                target.append(i)
                digital_text.pop(i, None)
                logger.warning(
                    f"[BalancedV2] Page {i + 1} digital output too short ({got} vs {expected} "
                    f"chars) - re-routing to {'LlamaParse' if target is lp_pages else 'VLM'}"
                )

            # 5. LlamaParse, full-page VLM and figure descriptions in parallel.
            scans_dir = work_dir / "scans"
            scans_dir.mkdir(parents=True, exist_ok=True)
            lp_result, vlm_text, (figures, figures_cached) = await asyncio.gather(
                self._llamaparse(pdf_path, lp_pages, options.cache_prefix),
                self._full_page_vlm(doc, sorted(vlm_pages), scans_dir),
                self._describe_figures(to_describe, options.cache_prefix),
            )
            lp_text = {i: _clean_llamaparse(t) for i, t in lp_result.pages.items()}

            # 6. Fallbacks: LlamaParse failures and near-empty scanned pages get a
            # full-page VLM pass; anything still without text is extracted digitally.
            second_pass = sorted(
                set(lp_result.failed)
                | {
                    i
                    for i, t in lp_text.items()
                    if "scanned" in plans[i].reasons and len(t) < _MIN_SCANNED_TEXT_CHARS
                }
            )
            if second_pass and can_vlm:
                vlm_text.update(await self._full_page_vlm(doc, second_pass, scans_dir))

            text_pages = set(lp_pages) | set(vlm_pages) | set(digital_pages)
            have_text = set(digital_text) | set(lp_text) | set(vlm_text)
            fallback_pages = sorted(text_pages - have_text)
            if fallback_pages:
                logger.warning(
                    f"[BalancedV2] Pages {[i + 1 for i in fallback_pages]} had no text from "
                    "their lane - falling back to digital extraction"
                )
                for i in fallback_pages:
                    redact_figure_labels(text_doc[i], plans[i].crops)
                digital_text.update(
                    await asyncio.to_thread(_extract_digital, text_doc, fallback_pages)
                )
        finally:
            text_doc.close()

        # 7. Merge in page order: text, then figure blocks, then link injection.
        described = dict(figures)
        for crop in all_crops:
            if crop.duplicate_of and crop.duplicate_of in figures:
                described[crop.id] = figures[crop.duplicate_of]

        sources: dict[int, str] = {}
        assembled: list[str] = []
        decorative = 0
        for plan in plans:
            i = plan.page_number
            if i in vlm_text and (i not in lp_text or len(vlm_text[i]) > len(lp_text[i])):
                text, sources[i] = vlm_text[i], "gemini"
            elif i in lp_text:
                text, sources[i] = lp_text[i], "llamaparse"
            elif i in digital_text:
                text, sources[i] = digital_text[i], "pymupdf"
            else:
                text = ""

            blocks: list[str] = []
            for crop in plan.crops:
                desc = described.get(crop.id)
                if desc is None:
                    continue
                if desc.decorative:
                    decorative += 1
                    continue
                blocks.append(format_figure(crop, desc))

            page_md = "\n\n".join(part for part in [text.strip(), *blocks] if part)
            if not page_md:
                continue
            # Link injection as the ABSOLUTE LAST STEP
            assembled.append(inject_links_inline(doc[i], page_md).strip())

        full_markdown = "\n\n".join(part for part in assembled if part)

        # 8. Usage, for cost tracking.
        crop_bytes = sum(len(c.image) for c in to_describe)
        image_tokens = sum(estimate_image_tokens(c) for c in to_describe)
        by_source = {
            s: sorted(i for i, src in sources.items() if src == s)
            for s in ("pymupdf", "llamaparse", "gemini")
        }
        metadata = {
            "strategy": "router_v2",
            "figure_text_engine": figure_engine.name.lower(),
            "llamaparse_enabled": use_llamaparse,
            "pages_by_source": by_source,
            # Kept for compatibility with v1 consumers of the metadata.
            "vlm_pages": by_source["gemini"],
            "vlm_page_count": len(by_source["gemini"]),
            "llamaparse_pages": len(lp_result.pages),
            "llamaparse_cached_pages": len(lp_result.cached),
            "llamaparse_jobs": lp_result.jobs,
            "llamaparse_failed_pages": lp_result.failed,
            # Only pages actually sent to LlamaParse this run are billed.
            "est_llamaparse_cost_usd": round(
                (len(lp_result.pages) - len(lp_result.cached)) * settings.LLAMAPARSE_COST_PER_PAGE,
                4,
            ),
            "crops_total": len(all_crops),
            "crops_sent": len(to_describe),
            "crops_described": len(figures),
            "crops_cached": figures_cached,
            "figure_batch_api": settings.VLM_FIGURE_BATCH_API,
            "crops_duplicate": sum(1 for c in all_crops if c.duplicate_of),
            "crops_decorative": decorative,
            "crops_filtered": dict(crop_ctx.filtered),
            "crop_bytes": crop_bytes,
            "est_image_tokens": image_tokens,
            "cost_guard_degraded_pages": degraded_pages,
            "cost_guard_skipped_crops": skipped_crops,
        }
        logger.info(
            f"[BalancedV2] Completed {pdf_path.name}: {len(full_markdown)} chars; pages "
            f"pymupdf={len(by_source['pymupdf'])} llamaparse={len(by_source['llamaparse'])} "
            f"gemini={len(by_source['gemini'])}; figures {len(figures)}/{len(to_describe)} "
            f"described ({crop_bytes // 1024} KiB, ~{image_tokens} image tokens); "
            f"~${metadata['est_llamaparse_cost_usd']} LlamaParse"
        )

        return ParsedDocument(
            markdown=full_markdown,
            total_pages=total_pages,
            tier_used=ParseTier.BALANCED,
            metadata=metadata,
        )

    async def _llamaparse(
        self, pdf_path: Path, pages: list[int], cache_prefix: str | None
    ) -> LlamaParseResult:
        """
        LlamaParse with a per-ingestion result cache in object storage, so a
        BullMQ retry of the same ingestion doesn't pay for pages twice. Cache
        errors never fail the parse: a failed read is a miss, a failed write is
        logged.
        """
        if not cache_prefix or not pages:
            return await llamaparse_service.parse_pages(pdf_path, pages)

        tag = f"{llamaparse_service.tier}-{llamaparse_service.version}"

        def _key(i: int) -> str:
            return f"{cache_prefix.rstrip('/')}/llamaparse/{tag}/page_{i + 1}.md"

        async def _read(i: int) -> tuple[int, str | None]:
            try:
                data = await asyncio.to_thread(storage_service.download_bytes, _key(i))
            except Exception as e:
                logger.warning(f"[BalancedV2] LlamaParse cache read failed for page {i + 1}: {e}")
                return i, None
            return i, data.decode("utf-8") if data is not None else None

        cached = {
            i: t for i, t in await asyncio.gather(*(_read(i) for i in pages)) if t is not None
        }
        result = await llamaparse_service.parse_pages(
            pdf_path, [i for i in pages if i not in cached]
        )

        async def _write(i: int, text: str) -> None:
            try:
                await asyncio.to_thread(
                    storage_service.upload_bytes,
                    text.encode("utf-8"),
                    _key(i),
                    "text/markdown; charset=utf-8",
                )
            except Exception as e:
                logger.warning(f"[BalancedV2] LlamaParse cache write failed for page {i + 1}: {e}")

        await asyncio.gather(*(_write(i, t) for i, t in result.pages.items()))
        if cached:
            logger.info(f"[BalancedV2] LlamaParse cache hit for {len(cached)} pages")
        result.pages.update(cached)
        result.cached = sorted(cached)
        return result

    async def _describe_figures(
        self, crops: list[Crop], cache_prefix: str | None
    ) -> tuple[dict[str, FigureDescription], int]:
        """
        Figure descriptions with the same per-ingestion cache as LlamaParse
        pages. The key covers the rendered pixels, caption, media resolution,
        model and prompt version, so changing any of them re-describes.
        Returns (descriptions by crop id, number served from the cache). No
        state is kept on the strategy: one instance serves concurrent jobs.
        """
        if not cache_prefix or not crops:
            return await vlm_service.describe_figures(crops), 0

        def _key(crop: Crop) -> str:
            ident = "|".join([crop.content_hash, crop.caption or "", media_resolution_for(crop)])
            digest = hashlib.sha256(ident.encode()).hexdigest()[:32]
            return (
                f"{cache_prefix.rstrip('/')}/figures/"
                f"{vlm_service.model}-{FIGURE_PROMPT_VERSION}/{digest}.json"
            )

        async def _read(crop: Crop) -> tuple[str, FigureDescription | None]:
            try:
                data = await asyncio.to_thread(storage_service.download_bytes, _key(crop))
                if data is None:
                    return crop.id, None
                return crop.id, FigureDescription.model_validate_json(data).model_copy(
                    update={"id": crop.id}
                )
            except Exception as e:
                logger.warning(f"[BalancedV2] Figure cache read failed for {crop.id}: {e}")
                return crop.id, None

        cached = {cid: d for cid, d in await asyncio.gather(*(_read(c) for c in crops)) if d}
        fresh = await vlm_service.describe_figures([c for c in crops if c.id not in cached])

        async def _write(crop: Crop) -> None:
            try:
                await asyncio.to_thread(
                    storage_service.upload_bytes,
                    fresh[crop.id].model_dump_json().encode("utf-8"),
                    _key(crop),
                    "application/json",
                )
            except Exception as e:
                logger.warning(f"[BalancedV2] Figure cache write failed for {crop.id}: {e}")

        await asyncio.gather(*(_write(c) for c in crops if c.id in fresh))
        return {**cached, **fresh}, len(cached)

    async def _full_page_vlm(
        self, doc: pymupdf.Document, pages: list[int], scans_dir: Path
    ) -> dict[int, str]:
        """Today's fallback: render each page and transcribe it with the VLM."""

        async def _one(i: int) -> tuple[int, str]:
            pix = await asyncio.to_thread(doc[i].get_pixmap, matrix=pymupdf.Matrix(2.5, 2.5))
            scan = scans_dir / f"page_{i + 1}.png"
            await asyncio.to_thread(pix.save, str(scan))
            return i, await vlm_service.process_image(scan, prompt_type="full_page_scan")

        results = await asyncio.gather(*(_one(i) for i in pages)) if pages else []
        return {i: t.strip() for i, t in results if t.strip()}
