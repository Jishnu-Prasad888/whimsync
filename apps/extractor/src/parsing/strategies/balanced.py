import asyncio
from pathlib import Path

import pymupdf
import pymupdf4llm

from ...schemas.parsing import PageComplexity, ParsedDocument, ParseOptions, ParseTier
from ...services.vlm_service import vlm_service
from ...utils.logger import get_logger
from ..complexity import analyze_page_complexity
from ..image_replacer import enrich_markdown_images
from ..link_injector import inject_links_inline
from .base import BaseParsingStrategy, format_page_signals, log_routing_summary

logger = get_logger("balanced_strategy")

# A digital page is re-routed to the VLM when its extracted markdown holds
# less than this fraction of the characters the raw text layer promises.
_MIN_DIGITAL_TEXT_RATIO = 0.25
# Only apply the ratio check once the text layer is long enough to matter.
_MIN_TEXT_LENGTH_FOR_RATIO_CHECK = 40


class BalancedParsingStrategy(BaseParsingStrategy):
    """
    Balanced Tier: Multi-signal complexity analysis dynamically routes clean digital pages
    to PyMuPDF4LLM and complex/scanned/table-heavy pages to Gemini VLM.
    """

    async def parse(
        self,
        doc: pymupdf.Document,
        pdf_path: Path,
        work_dir: Path,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        total_pages = len(doc)
        logger.info(
            f"[BalancedTier] Analyzing complexity across {total_pages} pages for {pdf_path.name}"
        )

        # 1. Analyze complexity for each page
        complexities: list[PageComplexity] = [
            analyze_page_complexity(doc[i], page_number=i) for i in range(total_pages)
        ]

        # 2. Determine VLM routing
        can_use_vlm = vlm_service.is_available()
        pages_to_vlm: list[int] = []

        for c in complexities:
            # Route to VLM if scanned full page image, garbled text, complex vector
            # grid table, vector chart/diagram, sparse text, or a (near-)textless
            # page of tiled scans / vector-drawn text that digital extraction
            # cannot recover.
            should_vlm = c.needs_ocr and (
                c.full_page_image
                or c.is_garbled
                or "vector-table" in c.reasons
                or "vector-graphic" in c.reasons
                or "sparse-text" in c.reasons
                or "no-text" in c.reasons
            )
            signals = format_page_signals(c)
            if c.is_empty:
                logger.info(f"[BalancedTier] Page {c.page_number + 1} -> EMPTY (skip) ({signals})")
            elif should_vlm and can_use_vlm:
                pages_to_vlm.append(c.page_number)
                logger.info(f"[BalancedTier] Page {c.page_number + 1} -> VLM ({signals})")
            elif should_vlm and not can_use_vlm:
                logger.info(
                    f"[BalancedTier] Page {c.page_number + 1} -> DIGITAL (VLM unavailable) ({signals})"
                )
            else:
                logger.info(f"[BalancedTier] Page {c.page_number + 1} -> DIGITAL ({signals})")

        # 3. Scoped digital extraction: only pages that will NOT be replaced by
        # VLM output (and are not blank) are extracted, so write_images=True never
        # dumps images of VLM pages to disk.
        images_dir = work_dir / "images"
        images_dir.mkdir(parents=True, exist_ok=True)

        def _extract_pages(page_numbers: list[int], write_images: bool) -> dict[int, str]:
            if not page_numbers:
                return {}
            chunks = pymupdf4llm.to_markdown(
                str(pdf_path),
                page_chunks=True,
                pages=page_numbers,
                write_images=write_images,
                image_path=str(images_dir),
                image_format="png",
                margins=(0, 50, 0, 50),
            )
            out: dict[int, str] = {}
            if len(chunks) == len(page_numbers):
                for page_idx, chunk in zip(page_numbers, chunks):
                    out[page_idx] = chunk.get("text", "")
            else:
                # Fall back to the chunk metadata page (1-based) when the
                # extractor collapses or splits pages unexpectedly.
                for chunk in chunks:
                    meta = chunk.get("metadata", {}) or {}
                    page_no = meta.get("page")
                    if page_no is None:
                        continue
                    out[int(page_no) - 1] = chunk.get("text", "")
            return out

        vlm_page_set = set(pages_to_vlm)
        digital_page_numbers = [
            i for i in range(total_pages) if i not in vlm_page_set and not complexities[i].is_empty
        ]
        digital_text = await asyncio.to_thread(_extract_pages, digital_page_numbers, True)

        # 4. Post-extraction sanity check: when a digital page's markdown is far
        # shorter than the visible text layer suggests, the digital pass failed
        # (masked text, dropped blocks) — re-route that page to the VLM.
        # Expected length is measured inside the extraction clip (margins crop
        # 50pt top/bottom), so headers and footers cannot trip the check.
        rerouted_pages: set[int] = set()
        if can_use_vlm:
            for i in digital_page_numbers:
                c = complexities[i]
                if c.text_length < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                    continue
                expected_len = len(doc[i].get_text(clip=doc[i].rect + (0, 50, 0, -50)).strip())
                if expected_len < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                    continue
                extracted_len = len(digital_text.get(i, "").strip())
                if extracted_len < _MIN_DIGITAL_TEXT_RATIO * expected_len:
                    pages_to_vlm.append(i)
                    rerouted_pages.add(i)
                    logger.warning(
                        f"[BalancedTier] Page {i + 1} digital output too short "
                        f"({extracted_len} chars vs {expected_len} in-clip text chars) - re-routing to VLM"
                    )
            vlm_page_set = set(pages_to_vlm)
            digital_text = {i: t for i, t in digital_text.items() if i not in vlm_page_set}

        # 5. Asynchronously process full-page VLM pages in parallel
        scans_dir = work_dir / "scans"
        scans_dir.mkdir(parents=True, exist_ok=True)

        async def _process_vlm_page(page_idx: int) -> tuple[int, str]:
            page = doc[page_idx]
            # Render at 2.5x resolution (~180 DPI, balanced speed & OCR fidelity)
            pix = await asyncio.to_thread(page.get_pixmap, matrix=pymupdf.Matrix(2.5, 2.5))
            scan_img = scans_dir / f"page_{page_idx + 1}.png"
            await asyncio.to_thread(pix.save, str(scan_img))

            md_text = await vlm_service.process_image(scan_img, prompt_type="full_page_scan")
            return page_idx, md_text

        vlm_tasks = [_process_vlm_page(idx) for idx in pages_to_vlm]
        vlm_results = dict(await asyncio.gather(*vlm_tasks)) if vlm_tasks else {}

        # 6. Lazy fallback: pages whose VLM call failed are digitally extracted
        # on demand (full extraction kept as the safety net, scoped to failures).
        failed_vlm_pages = [i for i in pages_to_vlm if not vlm_results.get(i, "").strip()]
        failed_vlm_set = set(failed_vlm_pages)
        if failed_vlm_pages:
            logger.warning(
                f"[BalancedTier] VLM failed for pages {[i + 1 for i in failed_vlm_pages]} - "
                "falling back to scoped digital extraction"
            )
            fallback_text = await asyncio.to_thread(_extract_pages, failed_vlm_pages, True)
            digital_text.update(fallback_text)

        # 7. Assemble ordered markdown and enrich digital pages
        assembled_pages: list[str] = []
        final_routes: dict[int, str] = {}
        for i in range(total_pages):
            c = complexities[i]
            # If the page was flagged as completely empty, emit nothing
            if c.is_empty:
                final_routes[i] = "empty (skipped)"
                logger.info(f"[BalancedTier] Page {i + 1} is empty. Skipping.")
                continue

            if i in vlm_results and vlm_results[i].strip():
                # Full page was already parsed through VLM in layout context.
                # Skip parsing any cropped images from this page separately.
                final_routes[i] = "vlm (re-routed: short-digital)" if i in rerouted_pages else "vlm"
                page_md = vlm_results[i].strip()
                final_page_md = inject_links_inline(doc[i], page_md)
                assembled_pages.append(final_page_md)
            else:
                # Digital page:
                final_routes[i] = "digital (vlm-fallback)" if i in failed_vlm_set else "digital"
                digital_page_text = digital_text.get(i, "")
                # 1. Enrich embedded chart/diagram images via VLM first
                enriched_text = await enrich_markdown_images(digital_page_text, images_dir)
                # 2. Link injection as the ABSOLUTE LAST STEP
                final_page_md = inject_links_inline(doc[i], enriched_text)
                assembled_pages.append(final_page_md.strip())

        log_routing_summary(logger, "BalancedTier", complexities, final_routes)
        full_markdown = "\n\n".join(part for part in assembled_pages if part)
        logger.info(
            f"[BalancedTier] Completed {pdf_path.name}: {len(full_markdown)} chars "
            f"({len(pages_to_vlm)} VLM pages, {total_pages - len(pages_to_vlm)} digital pages)"
        )

        return ParsedDocument(
            markdown=full_markdown,
            total_pages=total_pages,
            tier_used=ParseTier.BALANCED,
            metadata={
                "strategy": "hybrid_balanced",
                "vlm_page_count": len(pages_to_vlm),
                "vlm_pages": pages_to_vlm,
            },
        )
