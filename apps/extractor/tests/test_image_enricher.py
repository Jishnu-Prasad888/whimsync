import io
import random

from PIL import Image

from src.parsing.image_enricher import (
    ImageFilterConfig,
    apply_figure_descriptions,
    format_inline_figure,
    prepare_markdown_images,
    unwrap_picture_text,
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


def _structured(**fields) -> FigureDescription:
    return FigureDescription(
        id="p1_img1", decorative=False, description="Summary.", **{"kind": "diagram", **fields}
    )


def _assert_no_structure_in_blockquotes(md: str) -> None:
    for line in md.splitlines():
        if line.startswith(">"):
            body = line.lstrip("> ")
            assert not body.startswith(("```", "~~~", "|")), line


def test_diagram_mermaid_is_a_top_level_fence_below_the_summary():
    desc = _structured(
        text_in_image="Upload\nParse",
        mermaid='flowchart TD\n    A["Upload (PDF)"] --> B["Parse"]',
    )

    md = format_inline_figure(desc)

    assert md == (
        "\n\n> **[Figure (diagram)]**: Summary.\n"
        "> Text in image: Upload\n"
        "> Parse\n\n"
        '```mermaid\nflowchart TD\n    A["Upload (PDF)"] --> B["Parse"]\n```\n\n'
    )
    _assert_no_structure_in_blockquotes(md)


def test_mermaid_wrapped_in_fences_by_the_model_is_not_double_fenced():
    md = format_inline_figure(
        _structured(mermaid='```mermaid\nsequenceDiagram\n    A->>B: "hi"\n```')
    )

    assert md.count("```") == 2
    assert '```mermaid\nsequenceDiagram\n    A->>B: "hi"\n```' in md


def test_unsupported_or_empty_mermaid_is_dropped():
    assert "```" not in format_inline_figure(_structured(mermaid="A --> B"))
    assert "```" not in format_inline_figure(_structured(mermaid="   "))


def test_chart_data_table_is_a_top_level_gfm_table():
    table = "| Quarter | Revenue |\n| --- | ---: |\n| Q1 | 100 |\n| Q2 | [illegible] |"
    desc = _structured(kind="chart", data=f"```markdown\n{table}\n```")

    md = format_inline_figure(desc)

    assert md == f"\n\n> **[Figure (chart)]**: Summary.\n\n{table}\n\n"
    _assert_no_structure_in_blockquotes(md)


def test_table_with_notes_keeps_rows_in_their_own_block():
    data = "Values in USD\n| A | B |\n|---|---|\n| 1 | 2 |\nSource: annual report"

    md = format_inline_figure(_structured(kind="table", data=data))

    assert "Values in USD\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nSource: annual report" in md
    _assert_no_structure_in_blockquotes(md)


def test_plain_text_data_from_old_cache_stays_in_the_blockquote():
    md = format_inline_figure(_structured(kind="chart", data="Series A"))

    assert md == "\n\n> **[Figure (chart)]**: Summary.\n> Data: Series A\n\n"


def test_structured_figure_survives_inline_replacement(tmp_path):
    real = tmp_path / "flow.png"
    _write_png(real, 300, 200)
    digital = {0: f"Intro\n\n![]({real})\n\nOutro"}
    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=CFG)
    desc = _structured(mermaid='flowchart LR\n    A["x"] --> B["y"]')

    updated, _ = apply_figure_descriptions(digital, prepared, {"p1_img1": desc})

    assert updated[0] == (
        "Intro\n\n> **[Figure (diagram)]**: Summary.\n\n"
        '```mermaid\nflowchart LR\n    A["x"] --> B["y"]\n```\n\nOutro'
    )


def test_format_inline_figure_keeps_mermaid_with_frontmatter_and_directives():
    for source in (
        "---\ntitle: Flow\n---\nflowchart TD\nA-->B",
        "%%{init: {'theme': 'dark'}}%%\nflowchart TD\nA-->B",
    ):
        desc = FigureDescription(
            id="f", decorative=False, kind="diagram", description="d", mermaid=source
        )
        assert f"```mermaid\n{source}\n```" in format_inline_figure(desc)


def _picture_block(*lines: str) -> str:
    """The block PyMuPDF4LLM writes after an image that has a text layer."""
    body = "".join(f"{ln}<br>" for ln in lines)
    return f"<!-- Start of picture text -->\n{body}<!-- End of picture text -->\n"


def test_description_replaces_image_and_its_picture_text(tmp_path):
    real = tmp_path / "scheme.png"
    _write_png(real, 400, 300)
    block = _picture_block("O", "Peterson H + Ar", "olefination")
    digital = {0: f"Intro\n\n![]({real})\n\n\n{block}\n**Scheme 1.** Olefination.\n\nOutro"}

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=CFG)
    updated, _ = apply_figure_descriptions(digital, prepared, {"p1_img1": _structured()})

    # The caption sits below the picture text, not directly below the image.
    assert prepared.unique_images[0].caption == "Scheme 1. Olefination."
    assert updated[0] == (
        "Intro\n\n> **[Figure (diagram)]**: Summary.\n\n**Scheme 1.** Olefination.\n\nOutro"
    )


def test_each_image_consumes_only_its_own_picture_text(tmp_path):
    a, b = tmp_path / "a.png", tmp_path / "b.png"
    _write_png(a, 180, 180, color=(10, 20, 30))
    _write_png(b, 180, 180, color=(40, 50, 60))
    digital = {0: f"![]({a})\n\nBetween\n\n![]({b})\n\n{_picture_block('in b')}\nEnd"}

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=CFG)
    updated, _ = apply_figure_descriptions(digital, prepared, {"p1_img1": _structured()})

    assert updated[0] == "> **[Figure (diagram)]**: Summary.\n\nBetween\n\nin b\n\nEnd"


def test_undescribed_and_filtered_images_keep_picture_text_without_markers(tmp_path):
    failed, banner = tmp_path / "failed.png", tmp_path / "banner.png"
    _write_png(failed, 300, 200)
    _write_png(banner, 900, 65)  # filtered as a divider
    digital = {
        0: (
            f"![]({failed})\n\n{_picture_block('# Photo log', 'Case 7')}\n"
            f"![]({banner})\n\n{_picture_block('Section heading')}\nEnd"
        )
    }

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=1, config=CFG)
    updated, _ = apply_figure_descriptions(digital, prepared, {})

    assert updated[0] == "\\# Photo log\nCase 7\n\nSection heading\n\nEnd"


def test_decorative_and_furniture_images_drop_their_picture_text(tmp_path):
    digital = {}
    for p in range(4):
        logo = tmp_path / f"logo_{p}.png"
        _write_png(logo, 150, 150, color=(12, 80, 140))
        digital[p] = f"![]({logo})\n\n{_picture_block('ACME')}\nBody {p}"
    art = tmp_path / "art.png"
    _write_png(art, 200, 200)
    digital[0] += f"\n\n![]({art})\n\n{_picture_block('flourish')}"

    prepared = prepare_markdown_images(digital, tmp_path, total_pages=4, config=CFG)
    updated, decorative = apply_figure_descriptions(
        digital, prepared, {"p1_img1": _desc("p1_img1", decorative=True)}
    )

    assert decorative == 1
    assert updated == {p: f"Body {p}" for p in range(4)}


def test_picture_text_without_an_image_reference_is_unwrapped():
    md = f"Intro\n\n\n\n{_picture_block('Q1', 'Q2')}\nOutro"

    assert unwrap_picture_text(md) == "Intro\n\nQ1\nQ2\n\nOutro"
    assert unwrap_picture_text("No  blocks\n\n\n") == "No  blocks\n\n\n"


def test_picture_text_markers_match_the_installed_pymupdf4llm():
    """Guards the markers against a library upgrade changing them."""
    from pymupdf4llm.helpers.document_layout import picture_text_to_md

    md = picture_text_to_md([{"spans": [{"text": "Peterson"}]}, {"spans": [{"text": "R"}]}])

    assert unwrap_picture_text(md) == "Peterson\nR"
