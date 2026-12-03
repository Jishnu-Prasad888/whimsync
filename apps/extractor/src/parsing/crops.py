"""
Figure crops for parse router v2.

Pages whose plan carries visual jobs get their figures cut out as individual
crops (never whole pages), filtered, rendered and compressed before they reach
the VLM:

- raster crops: the rects where embedded images are drawn
- vector crops: clusters of drawings (charts, diagrams; not ruled tables or
  text decoration), grown to include the text labels sitting on them, plus
  padding

Crops are rendered from the page (not extracted from the image stream), so soft
masks, CMYK, JBIG2/JPX and overlaid annotations come out as they look.
"""

from __future__ import annotations

import hashlib
import io
import re
from collections import Counter
from dataclasses import dataclass, field
from typing import Literal

import pymupdf
from PIL import Image

from ..config import settings
from ..utils.logger import get_logger
from .complexity import _is_page_frame, figure_regions
from .router import PagePlan, Visual

logger = get_logger("crops")

CropKind = Literal["raster", "vector"]

# A caption starts with one of these words followed by a number ("Figure 3", "Fig. 2a").
_CAPTION_RE = re.compile(r"^\s*(figure|fig\.?|scheme|chart)\s*\d", re.IGNORECASE)
_CAPTION_MAX_GAP_PT = 40.0  # how far above/below a figure a caption may sit
_CAPTION_MAX_CHARS = 500
# A vector cluster mostly covered by an embedded image is that image's frame or
# overlay; the raster crop already covers it.
_RASTER_OVERLAP_SKIP = 0.8
_MAX_REENCODE_STEPS = 6
_MIN_JPEG_QUALITY = 50


@dataclass(frozen=True)
class CropConfig:
    min_area_ratio: float = 0.015
    min_side_pt: float = 50.0
    furniture_page_ratio: float = 0.30
    furniture_min_pages: int = 3
    max_aspect: float = 10.0
    padding_pt: float = 6.0
    dpi: int = 150
    max_edge_px: int = 1536
    jpeg_quality: int = 85
    max_bytes: int = 1_000_000

    @classmethod
    def from_settings(cls) -> CropConfig:
        return cls(
            min_area_ratio=settings.CROP_MIN_AREA_RATIO,
            min_side_pt=settings.CROP_MIN_SIDE_PT,
            furniture_page_ratio=settings.CROP_FURNITURE_PAGE_RATIO,
            furniture_min_pages=settings.CROP_FURNITURE_MIN_PAGES,
            max_aspect=settings.CROP_MAX_ASPECT,
            padding_pt=settings.CROP_PADDING_PT,
            dpi=settings.CROP_DPI,
            max_edge_px=settings.CROP_MAX_EDGE_PX,
            jpeg_quality=settings.CROP_JPEG_QUALITY,
            max_bytes=settings.CROP_MAX_BYTES,
        )


@dataclass
class Crop:
    id: str  # "p{page}_c{n}", page 1-based
    page_number: int  # 0-indexed
    kind: CropKind
    bbox: tuple[float, float, float, float]  # page coordinates (pt)
    image: bytes  # empty when duplicate_of is set
    mime_type: str
    width_px: int
    height_px: int
    content_hash: str
    caption: str | None = None
    xref: int | None = None
    # Earlier crop with the same image: describe once, reuse its description.
    duplicate_of: str | None = None
    # Text lines inside a vector crop (figure labels). The page text should drop
    # them so labels don't pollute the body text.
    label_rects: list[tuple[float, float, float, float]] = field(default_factory=list)


@dataclass
class CropContext:
    """Document-wide state shared by every page's crop extraction."""

    total_pages: int
    xref_pages: dict[int, set[int]]
    config: CropConfig = field(default_factory=CropConfig)
    # Dedupe registries: first crop id seen per image xref / per rendered image.
    seen_xrefs: dict[int, str] = field(default_factory=dict)
    seen_hashes: dict[str, str] = field(default_factory=dict)
    # Why candidate regions were dropped, for per-document usage logging.
    filtered: Counter[str] = field(default_factory=Counter)

    @classmethod
    def for_document(cls, doc: pymupdf.Document, config: CropConfig | None = None) -> CropContext:
        return cls(
            total_pages=len(doc),
            xref_pages=build_xref_map(doc),
            config=config or CropConfig.from_settings(),
        )

    def is_furniture(self, xref: int) -> bool:
        """Logos and header/footer art: the same image on a large share of pages."""
        pages = len(self.xref_pages.get(xref, ()))
        if pages < self.config.furniture_min_pages or self.total_pages == 0:
            return False
        return pages / self.total_pages > self.config.furniture_page_ratio


def build_xref_map(doc: pymupdf.Document) -> dict[int, set[int]]:
    """Image xref -> 0-indexed pages it is drawn on."""
    xref_pages: dict[int, set[int]] = {}
    for page_number in range(len(doc)):
        for img in doc[page_number].get_images(full=True):
            xref_pages.setdefault(img[0], set()).add(page_number)
    return xref_pages


def _reject_reason(rect: pymupdf.Rect, page_rect: pymupdf.Rect, cfg: CropConfig) -> str | None:
    """Size, background and divider filters shared by raster and vector crops."""
    if rect.is_empty:
        return "empty"
    if _is_page_frame(rect, page_rect):
        return "background"
    short, long = sorted((rect.width, rect.height))
    if short < cfg.min_side_pt or rect.get_area() < cfg.min_area_ratio * page_rect.get_area():
        return "too-small"
    if short > 0 and long / short > cfg.max_aspect:
        return "divider"
    return None


def _text_lines(page: pymupdf.Page) -> list[tuple[pymupdf.Rect, str]]:
    lines: list[tuple[pymupdf.Rect, str]] = []
    for block in page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT).get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            text = "".join(span.get("text", "") for span in line.get("spans", [])).strip()
            if text:
                lines.append((pymupdf.Rect(line["bbox"]), text))
    return lines


def _text_blocks(page: pymupdf.Page) -> list[tuple[pymupdf.Rect, str]]:
    blocks: list[tuple[pymupdf.Rect, str]] = []
    for b in page.get_text("blocks"):
        if len(b) >= 7 and b[6] == 0 and b[4].strip():
            blocks.append((pymupdf.Rect(b[:4]), " ".join(b[4].split())))
    return blocks


def find_caption(rect: pymupdf.Rect, blocks: list[tuple[pymupdf.Rect, str]]) -> str | None:
    """The nearest "Figure N ..." style text block just above or below `rect`."""
    best: tuple[float, str] | None = None
    for brect, text in blocks:
        if not _CAPTION_RE.match(text):
            continue
        if brect.x1 < rect.x0 or brect.x0 > rect.x1:
            continue  # no horizontal overlap
        below = brect.y0 - rect.y1
        above = rect.y0 - brect.y1
        gap = below if below >= -2 else above if above >= -2 else None
        if gap is None or gap > _CAPTION_MAX_GAP_PT:
            continue
        if best is None or gap < best[0]:
            best = (gap, text)
    if best is None:
        return None
    return best[1][:_CAPTION_MAX_CHARS]


def _merge_overlapping(rects: list[pymupdf.Rect]) -> list[pymupdf.Rect]:
    merged: list[pymupdf.Rect] = []
    for r in rects:
        r = pymupdf.Rect(r)
        overlapping = [m for m in merged if m.intersects(r)]
        while overlapping:
            for m in overlapping:
                merged.remove(m)
                r |= m
            overlapping = [m for m in merged if m.intersects(r)]
        merged.append(r)
    return merged


def _encode(img: Image.Image, kind: CropKind, cfg: CropConfig) -> tuple[bytes, str, Image.Image]:
    """
    JPEG for photographic (raster) sources, PNG for line art (vector) where lossy
    artifacts hurt small text. Over the size cap, lower JPEG quality first, then
    downscale.
    """
    quality = cfg.jpeg_quality
    data = b""
    for _ in range(_MAX_REENCODE_STEPS + 1):
        buf = io.BytesIO()
        if kind == "raster":
            img.save(buf, format="JPEG", quality=quality, optimize=True)
        else:
            img.save(buf, format="PNG", optimize=True)
        data = buf.getvalue()
        if len(data) <= cfg.max_bytes:
            break
        if kind == "raster" and quality - 15 >= _MIN_JPEG_QUALITY:
            quality -= 15
        else:
            w, h = img.size
            img = img.resize((max(1, int(w * 0.75)), max(1, int(h * 0.75))), Image.LANCZOS)
    return data, ("image/jpeg" if kind == "raster" else "image/png"), img


def render_crop(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    kind: CropKind,
    cfg: CropConfig,
    native_size: tuple[int, int] | None = None,
) -> tuple[bytes, str, int, int, str]:
    """
    Render `rect` at the configured DPI with the long edge capped, never above an
    embedded image's native resolution. Alpha is flattened onto white and every
    colourspace converted to RGB. Returns (bytes, mime, width, height, hash);
    the hash is over rendered pixels, so identical images dedupe regardless of
    encoding.
    """
    long_pt = max(rect.width, rect.height)
    zoom = min(cfg.dpi / 72.0, cfg.max_edge_px / long_pt)
    if native_size:
        native_long_px = max(native_size)
        if native_long_px > 0:
            zoom = min(zoom, native_long_px / long_pt)
    zoom = max(zoom, 0.1)

    pix = page.get_pixmap(
        matrix=pymupdf.Matrix(zoom, zoom),
        clip=rect,
        alpha=False,
        colorspace=pymupdf.csRGB,
    )
    content_hash = hashlib.sha256(pix.samples).hexdigest()
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    data, mime, img = _encode(img, kind, cfg)
    return data, mime, img.width, img.height, content_hash


def _raster_candidates(
    page: pymupdf.Page, ctx: CropContext
) -> list[tuple[pymupdf.Rect, int, tuple[int, int]]]:
    out: list[tuple[pymupdf.Rect, int, tuple[int, int]]] = []
    for img in page.get_images(full=True):
        xref, width, height = img[0], img[2], img[3]
        if ctx.is_furniture(xref):
            ctx.filtered["furniture"] += 1
            continue
        try:
            rects = page.get_image_rects(xref)
        except Exception as e:
            logger.warning(f"Page {page.number + 1}: image rects for xref {xref} failed: {e}")
            continue
        for r in rects:
            out.append((pymupdf.Rect(r) & page.rect, xref, (width, height)))
    return out


def _vector_candidates(
    page: pymupdf.Page,
    lines: list[tuple[pymupdf.Rect, str]],
    image_rects: list[pymupdf.Rect],
    cfg: CropConfig,
    ctx: CropContext,
) -> list[tuple[pymupdf.Rect, list[pymupdf.Rect]]]:
    """Drawing clusters grown to include their text labels, padded and merged."""
    grown: list[pymupdf.Rect] = []
    # Figures only: ruled tables go to the text engine and decoration around
    # text is already in the page text, so neither is cropped.
    for region in figure_regions(page):
        if any(
            (region & ir).get_area() >= _RASTER_OVERLAP_SKIP * region.get_area()
            for ir in image_rects
        ):
            ctx.filtered["raster-overlay"] += 1
            continue
        # Lines (not whole blocks) so a paragraph brushing the figure isn't swallowed.
        probe = region + (-cfg.padding_pt, -cfg.padding_pt, cfg.padding_pt, cfg.padding_pt)
        for lrect, _ in lines:
            if lrect.intersects(probe):
                region |= lrect
        grown.append(region)

    out: list[tuple[pymupdf.Rect, list[pymupdf.Rect]]] = []
    for region in _merge_overlapping(grown):
        padded = (
            region + (-cfg.padding_pt, -cfg.padding_pt, cfg.padding_pt, cfg.padding_pt)
        ) & page.rect
        labels = [lrect for lrect, _ in lines if lrect in padded]
        out.append((padded, labels))
    return out


def extract_crops(page: pymupdf.Page, plan: PagePlan, ctx: CropContext) -> list[Crop]:
    """
    Crops for the visual jobs in `plan`. A crop that fails to render is skipped
    and logged; the page text is unaffected.
    """
    if plan.visual == Visual.NONE:
        return []

    cfg = ctx.config
    page_label = plan.page_number + 1
    crops: list[Crop] = []
    blocks = _text_blocks(page)

    def _add(
        rect: pymupdf.Rect,
        kind: CropKind,
        xref: int | None = None,
        native_size: tuple[int, int] | None = None,
        labels: list[pymupdf.Rect] | None = None,
    ) -> None:
        crop_id = f"p{page_label}_c{len(crops) + 1}"
        caption = find_caption(rect, blocks)
        bbox = (rect.x0, rect.y0, rect.x1, rect.y1)
        label_rects = [(r.x0, r.y0, r.x1, r.y1) for r in labels or []]

        duplicate_of = ctx.seen_xrefs.get(xref) if xref is not None else None
        data, mime, w, h, content_hash = b"", "", 0, 0, ""
        if duplicate_of is None:
            try:
                data, mime, w, h, content_hash = render_crop(page, rect, kind, cfg, native_size)
            except Exception as e:
                ctx.filtered["render-error"] += 1
                logger.warning(f"Page {page_label}: rendering {kind} crop {bbox} failed: {e}")
                return
            duplicate_of = ctx.seen_hashes.get(content_hash)
            if duplicate_of is None:
                ctx.seen_hashes[content_hash] = crop_id
                if xref is not None:
                    ctx.seen_xrefs[xref] = crop_id
            else:
                data = b""  # same pixels as an earlier crop: don't send them twice

        crops.append(
            Crop(
                id=crop_id,
                page_number=plan.page_number,
                kind=kind,
                bbox=bbox,
                image=data,
                mime_type=mime,
                width_px=w,
                height_px=h,
                content_hash=content_hash,
                caption=caption,
                xref=xref,
                duplicate_of=duplicate_of,
                label_rects=label_rects,
            )
        )

    raster = _raster_candidates(page, ctx)

    if plan.visual & Visual.RASTER_CROPS:
        for rect, xref, native_size in raster:
            reason = _reject_reason(rect, page.rect, cfg)
            if reason:
                ctx.filtered[reason] += 1
                continue
            _add(rect, "raster", xref=xref, native_size=native_size)

    if plan.visual & Visual.VECTOR_CROPS:
        lines = _text_lines(page)
        image_rects = [rect for rect, _, _ in raster]
        for rect, labels in _vector_candidates(page, lines, image_rects, cfg, ctx):
            reason = _reject_reason(rect, page.rect, cfg)
            if reason:
                ctx.filtered[reason] += 1
                continue
            _add(rect, "vector", labels=labels)

    return crops


def redact_figure_labels(page: pymupdf.Page, crops: list[Crop]) -> int:
    """
    Remove vector-figure label text from `page` so digital extraction doesn't
    mix labels ("OTBS", "Ph") into the body text. Images and drawings are left
    untouched. Mutates the page: run it on a copy of the document. Returns the
    number of rects redacted.
    """
    rects = [pymupdf.Rect(r) for c in crops if c.page_number == page.number for r in c.label_rects]
    for r in rects:
        page.add_redact_annot(r)
    if rects:
        page.apply_redactions(
            images=pymupdf.PDF_REDACT_IMAGE_NONE,
            graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
        )
    return len(rects)
