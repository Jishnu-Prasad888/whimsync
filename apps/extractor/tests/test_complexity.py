import pymupdf

from src.parsing.complexity import analyze_page_complexity


def _new_page():
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    return doc, page


def test_analyze_empty_page():
    doc, page = _new_page()

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.page_number == 0
    assert complexity.text_length == 0
    assert complexity.full_page_image is False
    assert complexity.is_empty is True
    assert "empty" in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_analyze_digital_text_page():
    doc, page = _new_page()

    # Insert plenty of digital text across multiple paragraphs
    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector, "
        "Redis with BullMQ, and S3-compatible storage. This document serves as a "
        "specification for multi-stage file ingestion and citation bounding box generation."
    )
    for i in range(10):
        page.insert_text(pymupdf.Point(50, 50 + (i * 30)), text)

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.page_number == 0
    assert complexity.text_length > 200
    assert complexity.is_garbled is False
    assert complexity.full_page_image is False
    assert complexity.text_coverage > 0.05
    assert "scanned" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_no_text_tiled_images_routes_to_vlm():
    """A page made of several tiled images and (almost) no text must not stay digital."""
    doc, page = _new_page()

    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 120))
    tiles = [
        pymupdf.Rect(0, 0, 295, 395),
        pymupdf.Rect(305, 0, 595, 395),
        pymupdf.Rect(0, 405, 295, 795),
        pymupdf.Rect(305, 405, 595, 795),
    ]
    for rect in tiles:
        page.insert_image(rect, pixmap=pix)

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.text_length < 20
    assert complexity.raster_coverage > 0.5
    assert not complexity.full_page_image  # no single image covers the page
    assert "no-text" in complexity.reasons
    assert complexity.needs_ocr is True
    doc.close()


def test_no_text_vector_drawn_page_routes_to_vlm():
    """A page of vector drawings (e.g. a chart) with no extractable text must route."""
    doc, page = _new_page()

    # A filled vector blob that is not a grid: several overlapping circles.
    for y in range(50, 750, 40):
        page.draw_circle(pymupdf.Point(300, y), radius=30, color=(0, 0, 0), fill=(0.8, 0.8, 0.8))

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.text_length < 20
    assert complexity.vg_coverage > 0
    assert "no-text" in complexity.reasons
    assert complexity.needs_ocr is True
    doc.close()


def test_vector_grid_table_detected():
    """Several horizontal AND vertical rules forming a grid must be flagged as a table."""
    doc, page = _new_page()

    ys = [100, 200, 300, 400, 500]
    for y in ys:
        page.draw_line(pymupdf.Point(50, y), pymupdf.Point(550, y), color=(0, 0, 0))
    xs = [100, 200, 300, 400, 500]
    for x in xs:
        page.draw_line(pymupdf.Point(x, 100), pymupdf.Point(x, 500), color=(0, 0, 0))

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" in complexity.reasons
    assert complexity.needs_ocr is True
    doc.close()


def test_underlines_are_not_a_table():
    """Text underlines (many horizontal, no vertical rules) must not trigger vector-table."""
    doc, page = _new_page()

    text = "This is a long paragraph of clean digital text. " * 8
    for i in range(10):
        y = 80 + (i * 60)
        page.insert_text(pymupdf.Point(50, y), text)
        # long underline stroke beneath each line
        page.draw_line(pymupdf.Point(50, y + 5), pymupdf.Point(540, y + 5), color=(0, 0, 0))

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.text_length > 200
    assert "vector-table" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_page_border_is_not_a_table():
    """A single page border rectangle (2 horizontal + 2 vertical rules) is not a grid."""
    doc, page = _new_page()

    page.draw_rect(pymupdf.Rect(30, 30, 570, 770))
    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector, "
        "Redis with BullMQ, and S3-compatible storage. This document serves as a "
        "specification for multi-stage file ingestion and citation bounding box generation."
    )
    for i in range(10):
        page.insert_text(pymupdf.Point(50, 60 + (i * 30)), text)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_highlight_box_is_not_a_table():
    """A highlight box around a text block (2x2 rules) must not trigger vector-table."""
    doc, page = _new_page()

    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector, "
        "Redis with BullMQ, and S3-compatible storage. This document serves as a "
        "specification for multi-stage file ingestion and citation bounding box generation."
    )
    for i in range(10):
        page.insert_text(pymupdf.Point(50, 60 + (i * 30)), text)
    page.draw_rect(pymupdf.Rect(45, 40, 555, 120), fill=(1, 1, 0.6), color=None)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_vector_chart_page_flags_vector_graphic():
    """A line chart (axes + polyline, no grid) must be routed to the VLM, not lost digitally."""
    doc, page = _new_page()

    # Axes: one long horizontal, one long vertical stroke.
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(560, 700), color=(0, 0, 0))
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(80, 100), color=(0, 0, 0))
    # A tall zigzag polyline spanning the plot area.
    xs = list(range(100, 550, 25))
    for x0, x1 in zip(xs, xs[1:]):
        y0 = 700 - (x0 - 100) * 1.1 % 500
        y1 = 700 - (x1 - 100) * 1.1 % 500
        page.draw_line(pymupdf.Point(x0, y0), pymupdf.Point(x1, y1), color=(0, 0, 1))

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage > 0.10
    assert "vector-table" not in complexity.reasons  # axes alone are not a grid
    assert "vector-graphic" in complexity.reasons
    assert complexity.needs_ocr is True
    doc.close()


def test_border_plus_callout_box_is_not_a_table():
    """A page border plus one callout box (4 h + 4 v rect edges) is not a grid."""
    doc, page = _new_page()

    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector, "
        "Redis with BullMQ, and S3-compatible storage. This document serves as a "
        "specification for multi-stage file ingestion and citation bounding box generation."
    )
    for i in range(10):
        page.insert_text(pymupdf.Point(50, 60 + (i * 30)), text)
    # Full page border
    page.draw_rect(pymupdf.Rect(30, 30, 570, 770), color=(0.2, 0.2, 0.2))
    # One callout box
    page.draw_rect(pymupdf.Rect(60, 600, 300, 700), fill=(1, 0.95, 0.8), color=(0.5, 0.4, 0.2))

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_white_fill_background_boxes_are_ignored():
    """White-filled borderless text-line background rects (e.g. SEC filings) are ignored."""
    doc, page = _new_page()

    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector. "
    )
    for i in range(25):
        y = 60 + (i * 15)
        page.draw_rect(pymupdf.Rect(70, y - 10, 530, y + 2), fill=(1, 1, 1), color=None)
        page.insert_text(pymupdf.Point(72, y), text)

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage == 0.0
    assert "vector-graphic" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_zero_opacity_drawings_are_ignored():
    """Drawings with zero stroke and fill opacity must not trigger vector-graphic."""
    doc, page = _new_page()

    text = (
        "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
        "retrieval and atomic status transitions. "
    )
    for i in range(10):
        page.insert_text(pymupdf.Point(50, 60 + (i * 30)), text)
    page.draw_rect(
        pymupdf.Rect(60, 60, 520, 600),
        color=(0, 0, 0),
        fill=(0.2, 0.2, 0.2),
        stroke_opacity=0.0,
        fill_opacity=0.0,
    )

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage == 0.0
    assert "vector-graphic" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()
