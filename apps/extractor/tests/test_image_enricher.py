import io
import random

from PIL import Image

from src.parsing.image_enricher import (
    ImageFilterConfig,
    apply_figure_descriptions,
    prepare_markdown_images,
)
from src.schemas.parsing import FigureDescription

CFG = ImageFilterConfig()


def _write_png(
    path,
    width: int,
    height: int,
    *,
    color=(30, 120, 200),
    noise: bool = False,
    rgba: bool = False,
    compress_level: int = 6,
):
    mode = "RGBA" if rgba else "RGB"
    fill = (*color, 255) if rgba else color
    img = Image.new(mode, (width, height), fill)
    if noise:
        rng = random.Random(7)
        img.putdata(
            [
                (rng.randrange(256), rng.randrange(256), rng.randrange(256))
                for _ in range(width * height)
            ]
        )
    img.save(path, format="PNG", compress_level=compress_level)


def _desc(uid: str, *, decorative: bool = False) -> FigureDescription:
    return FigureDescription(
        id=uid,
        decorative=decorative,
        kind="chart",
        description=f"Summary for {uid}.",
        text_in_image="Q1: 100",
        data="Series A",
    )


def test_filters_tiny_and_divider_images_and_strips_placeholders(tmp_path):
    tiny = tmp_path / "tiny.png"
    divider = tmp_path / "divider.png"
    real = tmp_path / "chart.png"
    _write_png(tiny, 40, 40)
    _write_png(divider, 900, 65)  # aspect > 10
    _write_png(real, 400, 300, rgba=True)

    digital = {
        0: (
            f"Intro\n\n![]({tiny})\n\n![]({divider})\n\n"
            f"![]({real})\n\nFigure 1: Quarterly revenue.\n\nOutro"
        )
    }

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=CFG)

    assert prepared.total_occurrences == 3
    assert prepared.filtered == {"too-small": 1, "divider": 1}
    assert len(prepared.unique_images) == 1
    img = prepared.unique_images[0]
    assert img.id == "p1_img1"
    assert img.mime_type == "image/jpeg"
    assert img.image[:3] == b"\xff\xd8\xff"
    assert img.caption == "Figure 1: Quarterly revenue."

    updated, decorative = apply_figure_descriptions(
        digital, prepared, {"p1_img1": _desc("p1_img1")}
    )
    assert decorative == 0
    assert "tiny.png" not in updated[0]
    assert "divider.png" not in updated[0]
    assert "chart.png" not in updated[0]
    assert "> **[Figure (chart)]**: Summary for p1_img1." in updated[0]
    assert (
        updated[0].index("Intro")
        < updated[0].index("Summary for p1_img1.")
        < updated[0].index("Outro")
    )


def test_furniture_image_on_many_pages_is_dropped(tmp_path):
    digital = {}
    for p in range(4):
        logo = tmp_path / f"logo_{p}.png"
        _write_png(logo, 150, 150, color=(12, 80, 140))
        digital[p] = f"Header\n\n![]({logo})\n\nBody {p}"

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=4, config=CFG)

    assert prepared.unique_images == []
    assert prepared.filtered["furniture"] == 4
    updated, _ = apply_figure_descriptions(digital, prepared, {})
    for p in range(4):
        assert "logo_" not in updated[p]
        assert f"Body {p}" in updated[p]


def test_duplicate_pixels_across_files_are_described_once_and_reused(tmp_path):
    p0 = tmp_path / "fig_a.png"
    p1 = tmp_path / "fig_b.png"
    _write_png(p0, 200, 200, color=(90, 20, 180), compress_level=1)
    _write_png(p1, 200, 200, color=(90, 20, 180), compress_level=9)

    digital = {0: f"Page 1\n\n![]({p0})", 1: f"Page 2\n\n![]({p1})"}
    prepared = prepare_markdown_images(digital, tmp_path, total_pages=2, config=CFG)

    assert len(prepared.unique_images) == 1
    assert prepared.duplicate_count == 1

    updated, _ = apply_figure_descriptions(digital, prepared, {"p1_img1": _desc("p1_img1")})
    assert "Summary for p1_img1." in updated[0]
    assert "Summary for p1_img1." in updated[1]


def test_oversized_image_is_resized_and_compressed_under_cap(tmp_path):
    huge = tmp_path / "huge.png"
    _write_png(huge, 2400, 1200, noise=True)
    cfg = ImageFilterConfig(max_edge_px=1000, max_bytes=40_000)
    digital = {0: f"![]({huge})"}

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=cfg)

    (img,) = prepared.unique_images
    assert max(img.width_px, img.height_px) <= 1000
    assert 0 < len(img.image) <= 40_000
    with Image.open(io.BytesIO(img.image)) as decoded:
        assert decoded.mode == "RGB"


def test_decorative_and_cost_guarded_images_strip_placeholders(tmp_path):
    a = tmp_path / "a.png"
    b = tmp_path / "b.png"
    _write_png(a, 180, 180, color=(10, 20, 30))
    _write_png(b, 180, 180, color=(40, 50, 60))
    digital = {0: f"Keep\n\n![]({a})\n\n![]({b})\n\nEnd"}

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, max_images=1, config=CFG)

    assert len(prepared.unique_images) == 1
    assert prepared.skipped_ids == ["p1_img2"]

    updated, decorative = apply_figure_descriptions(
        digital, prepared, {"p1_img1": _desc("p1_img1", decorative=True)}
    )
    assert decorative == 1
    assert updated[0] == "Keep\n\nEnd"
