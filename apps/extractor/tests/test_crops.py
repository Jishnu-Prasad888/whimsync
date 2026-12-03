import io
import random

import pymupdf
import pytest
from PIL import Image

from src.parsing import complexity
from src.parsing.crops import (
    CropConfig,
    CropContext,
    build_xref_map,
    extract_crops,
    find_caption,
    redact_figure_labels,
)
from src.parsing.router import PagePlan, TextEngine, Visual

W, H = 600, 800
CFG = CropConfig()


def _png(
    width: int, height: int, noise: bool = False, color=(200, 40, 40), compress_level: int = 6
) -> bytes:
    img = Image.new("RGB", (width, height), color)
    if noise:
        rng = random.Random(7)
        img.putdata(
            [
                (rng.randrange(256), rng.randrange(256), rng.randrange(256))
                for _ in range(width * height)
            ]
        )
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=compress_level)
    return buf.getvalue()


def _plan(page_number: int, visual: Visual) -> PagePlan:
    return PagePlan(page_number, ["test"], TextEngine.PYMUPDF, visual)


def _ctx(doc: pymupdf.Document, cfg: CropConfig = CFG) -> CropContext:
    return CropContext.for_document(doc, cfg)


def _draw_chart(page: pymupdf.Page, x0: float = 100, y0: float = 150) -> None:
    """Axes, bars and labels: a small bar chart drawn as vector art."""
    shape = page.new_shape()
    shape.draw_line((x0, y0), (x0, y0 + 250))
    shape.draw_line((x0, y0 + 250), (x0 + 350, y0 + 250))
    shape.finish(color=(0, 0, 0), width=1)
    for i, height in enumerate((120, 200, 80, 160)):
        bx = x0 + 30 + i * 80
        shape.draw_rect(pymupdf.Rect(bx, y0 + 250 - height, bx + 50, y0 + 250))
        shape.finish(color=(0, 0, 0), fill=(0.2, 0.4, 0.8))
    shape.commit()
    page.insert_text((x0 + 35, y0 + 265), "OTBS", fontsize=9)
    page.insert_text((x0 + 115, y0 + 265), "Ph", fontsize=9)


def test_no_visual_jobs_means_no_crops():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(pymupdf.Rect(100, 100, 400, 400), stream=_png(300, 300))

    assert extract_crops(page, _plan(0, Visual.NONE), _ctx(doc)) == []


def test_raster_crop_is_rendered_as_jpeg_with_caption():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(pymupdf.Rect(100, 100, 400, 400), stream=_png(600, 600))
    page.insert_text((100, 420), "Figure 3: Quarterly revenue by region.", fontsize=10)

    crops = extract_crops(page, _plan(0, Visual.RASTER_CROPS), _ctx(doc))

    assert len(crops) == 1
    crop = crops[0]
    assert crop.id == "p1_c1"
    assert crop.kind == "raster"
    assert crop.mime_type == "image/jpeg"
    assert crop.image[:3] == b"\xff\xd8\xff"  # JPEG magic
    assert crop.caption is not None and crop.caption.startswith("Figure 3")
    assert crop.duplicate_of is None
    # 300pt at 150 DPI would be 625px; the 600px source caps it.
    assert max(crop.width_px, crop.height_px) <= 600
    with Image.open(io.BytesIO(crop.image)) as img:
        assert img.mode == "RGB"


def test_raster_crop_never_upscales_past_native_resolution():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(pymupdf.Rect(100, 100, 400, 400), stream=_png(40, 40))

    (crop,) = extract_crops(page, _plan(0, Visual.RASTER_CROPS), _ctx(doc))

    assert max(crop.width_px, crop.height_px) <= 41


def test_long_edge_is_capped():
    doc = pymupdf.open()
    page = doc.new_page(width=2000, height=2000)
    page.insert_image(pymupdf.Rect(0, 0, 1900, 1000), stream=_png(4000, 2100))

    (crop,) = extract_crops(page, _plan(0, Visual.RASTER_CROPS), _ctx(doc))

    assert max(crop.width_px, crop.height_px) <= CFG.max_edge_px


def test_oversized_crop_is_reencoded_under_the_byte_cap():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(pymupdf.Rect(50, 50, 550, 550), stream=_png(500, 500, noise=True))
    cfg = CropConfig(max_bytes=60_000)

    (crop,) = extract_crops(page, _plan(0, Visual.RASTER_CROPS), _ctx(doc, cfg))

    assert 0 < len(crop.image) <= 60_000


@pytest.mark.parametrize(
    ("rect", "reason"),
    [
        (pymupdf.Rect(100, 100, 140, 140), "too-small"),  # side < 50pt
        (pymupdf.Rect(0, 0, W, H), "background"),  # full page
        (pymupdf.Rect(0, 100, 590, 155), "divider"),  # 590 x 55: aspect > 10
    ],
)
def test_filters_drop_small_background_and_divider_images(rect, reason):
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(rect, stream=_png(100, 100), keep_proportion=False)
    ctx = _ctx(doc)

    assert extract_crops(page, _plan(0, Visual.RASTER_CROPS), ctx) == []
    assert ctx.filtered[reason] == 1


def test_furniture_image_on_most_pages_is_dropped():
    doc = pymupdf.open()
    logo = _png(200, 200, color=(10, 120, 10))
    xref = 0
    for _ in range(4):
        page = doc.new_page(width=W, height=H)
        xref = page.insert_image(pymupdf.Rect(200, 200, 400, 400), stream=logo, xref=xref)
    ctx = _ctx(doc)

    assert build_xref_map(doc)[xref] == {0, 1, 2, 3}
    assert extract_crops(doc[2], _plan(2, Visual.RASTER_CROPS), ctx) == []
    assert ctx.filtered["furniture"] == 1


def test_image_on_few_pages_is_not_furniture():
    doc = pymupdf.open()
    img = _png(200, 200)
    page0 = doc.new_page(width=W, height=H)
    xref = page0.insert_image(pymupdf.Rect(200, 200, 400, 400), stream=img)
    page1 = doc.new_page(width=W, height=H)
    page1.insert_image(pymupdf.Rect(200, 200, 400, 400), stream=img, xref=xref)
    ctx = _ctx(doc)

    first = extract_crops(doc[0], _plan(0, Visual.RASTER_CROPS), ctx)
    second = extract_crops(doc[1], _plan(1, Visual.RASTER_CROPS), ctx)

    # 2 of 2 pages, but below the 3-page minimum: described once, then reused.
    assert len(first) == 1 and first[0].duplicate_of is None
    assert len(second) == 1
    assert second[0].duplicate_of == "p1_c1"
    assert second[0].image == b""


def test_identical_pixels_dedupe_across_different_xrefs():
    doc = pymupdf.open()
    # Same pixels, different encodings, so PyMuPDF stores two separate image xrefs.
    for level in (1, 9):
        page = doc.new_page(width=W, height=H)
        page.insert_image(
            pymupdf.Rect(200, 200, 400, 400), stream=_png(200, 200, compress_level=level)
        )
    ctx = _ctx(doc)

    (a,) = extract_crops(doc[0], _plan(0, Visual.RASTER_CROPS), ctx)
    (b,) = extract_crops(doc[1], _plan(1, Visual.RASTER_CROPS), ctx)

    assert a.xref != b.xref
    assert b.duplicate_of == a.id
    assert b.content_hash == a.content_hash


def test_vector_crop_wraps_chart_and_its_labels():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    _draw_chart(page)
    page.insert_text((50, 700), "Body text far below the figure.", fontsize=11)

    crops = extract_crops(page, _plan(0, Visual.VECTOR_CROPS), _ctx(doc))

    assert len(crops) == 1
    crop = crops[0]
    assert crop.kind == "vector"
    assert crop.mime_type == "image/png"
    assert crop.image[:8] == b"\x89PNG\r\n\x1a\n"
    x0, y0, x1, y1 = crop.bbox
    assert x0 <= 100 - CFG.padding_pt + 0.5 and y1 >= 400  # axes + label row
    assert len(crop.label_rects) == 2  # "OTBS", "Ph"; body text is not a label


def test_redact_figure_labels_removes_only_label_text():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    _draw_chart(page)
    page.insert_text((50, 700), "Body text far below the figure.", fontsize=11)
    drawings_before = len(page.get_drawings())
    crops = extract_crops(page, _plan(0, Visual.VECTOR_CROPS), _ctx(doc))

    assert redact_figure_labels(page, crops) == 2

    words = {w[4] for w in page.get_text("words")}
    assert "OTBS" not in words and "Ph" not in words
    assert "Body text far below the figure." in page.get_text()
    assert len(page.get_drawings()) == drawings_before


def test_vector_cluster_over_an_image_is_left_to_the_raster_crop():
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.insert_image(pymupdf.Rect(100, 100, 400, 400), stream=_png(300, 300))
    page.draw_rect(pymupdf.Rect(100, 100, 400, 400), color=(0, 0, 0), width=2)
    ctx = _ctx(doc)

    crops = extract_crops(page, _plan(0, Visual.RASTER_CROPS | Visual.VECTOR_CROPS), ctx)

    assert [c.kind for c in crops] == ["raster"]
    assert ctx.filtered["raster-overlay"] == 1


def test_pathological_drawing_count_collapses_to_one_region(monkeypatch):
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    page.draw_rect(pymupdf.Rect(50, 50, 150, 150), color=(0, 0, 0))
    page.draw_rect(pymupdf.Rect(400, 500, 500, 600), color=(0, 0, 0))
    drawings = complexity.content_drawings(page)

    assert len(complexity.cluster_vector_regions(page, drawings)) == 2

    monkeypatch.setattr(complexity, "MAX_DRAWINGS_FOR_CLUSTERING", 1)
    (region,) = complexity.cluster_vector_regions(page, drawings)
    assert region == page.rect


def test_find_caption_prefers_nearest_figure_label():
    figure = pymupdf.Rect(100, 100, 400, 300)
    blocks = [
        (pymupdf.Rect(100, 330, 400, 345), "Figure 2: further away"),
        (pymupdf.Rect(100, 305, 400, 318), "Fig. 1a Closest caption"),
        (pymupdf.Rect(100, 310, 400, 320), "Not a caption at all"),
        (pymupdf.Rect(450, 305, 550, 318), "Figure 9: no horizontal overlap"),
    ]

    assert find_caption(figure, blocks) == "Fig. 1a Closest caption"
    assert find_caption(figure, blocks[2:]) is None


def test_vector_crops_skip_ruled_tables():
    """With a table and a chart on one page, only the chart is cropped."""
    doc = pymupdf.open()
    page = doc.new_page(width=W, height=H)
    for r in range(5):
        page.draw_line(pymupdf.Point(60, 120 + r * 25), pymupdf.Point(510, 120 + r * 25))
    for c in range(4):
        page.draw_line(pymupdf.Point(60 + c * 150, 120), pymupdf.Point(60 + c * 150, 220))
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(540, 700))
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(80, 330))
    pts = [(80, 690), (150, 600), (220, 640), (290, 450), (360, 500), (430, 360)]
    for a, b in zip(pts, pts[1:]):
        page.draw_line(pymupdf.Point(*a), pymupdf.Point(*b))

    crops = extract_crops(page, _plan(0, Visual.VECTOR_CROPS), CropContext.for_document(doc))

    assert len(crops) == 1
    assert crops[0].kind == "vector"
    assert crops[0].bbox[1] > 230  # the chart, below the table
    doc.close()
