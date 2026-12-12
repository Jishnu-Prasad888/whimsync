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


_LINE = "Some ordinary paragraph text for the page, long enough to be a line."


def _text_page(lines: int = 10):
    doc, page = _new_page()
    for i in range(lines):
        page.insert_text(pymupdf.Point(60, 80 + (i * 20)), _LINE)
    return doc, page


def test_highlighted_paragraph_is_not_a_vector_graphic():
    """Per-line highlight fills behind text are decoration, not a chart."""
    doc, page = _text_page()
    for i in range(10):
        page.draw_rect(pymupdf.Rect(58, 68 + i * 20, 540, 84 + i * 20), color=None, fill=(1, 1, 0))

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage > 0.10
    assert "vector-graphic" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_page_border_and_framed_callout_are_not_vector_graphics():
    """A page border plus a box drawn around text stays on the digital path."""
    doc, page = _text_page()
    page.draw_rect(pymupdf.Rect(20, 20, 580, 780))
    page.draw_rect(pymupdf.Rect(50, 400, 500, 520))
    for i in range(5):
        page.insert_text(pymupdf.Point(60, 420 + (i * 20)), _LINE)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-graphic" not in complexity.reasons
    assert "vector-table" not in complexity.reasons
    assert complexity.needs_ocr is False
    doc.close()


def test_bar_chart_is_still_a_vector_graphic():
    """Boxes with little text over them (bars + axes) remain a chart."""
    doc, page = _text_page()
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(540, 700))
    page.draw_line(pymupdf.Point(80, 700), pymupdf.Point(80, 250))
    for k in range(6):
        page.draw_rect(
            pymupdf.Rect(100 + k * 70, 700 - (k + 2) * 50, 150 + k * 70, 700),
            color=None,
            fill=(0.2, 0.4, 0.8),
        )

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_table_drawn_as_one_path_is_a_vector_table():
    """Cell boxes emitted as a single drawing must still be detected as a grid."""
    doc, page = _text_page()
    shape = page.new_shape()
    for r in range(4):
        for col in range(3):
            shape.draw_rect(
                pymupdf.Rect(60 + col * 150, 300 + r * 30, 210 + col * 150, 330 + r * 30)
            )
    shape.finish(color=(0, 0, 0))
    shape.commit()
    for r in range(4):
        for col in range(3):
            page.insert_text(pymupdf.Point(66 + col * 150, 320 + r * 30), f"cell {r}{col}")

    assert len(page.get_drawings()) == 1
    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" in complexity.reasons
    doc.close()


def test_full_bleed_diagram_sharing_a_path_with_its_border_is_kept():
    """Stripping a page border must not discard the diagram drawn in the same path."""
    doc, page = _new_page()
    page.insert_text(pymupdf.Point(100, 100), "Architecture overview diagram title text here")
    shape = page.new_shape()
    shape.draw_rect(pymupdf.Rect(10, 10, 590, 790))
    for k in range(6):
        shape.draw_line(pymupdf.Point(30 + k * 90, 40), pymupdf.Point(300, 760))
    shape.finish(color=(0, 0, 1))
    shape.commit()

    assert len(page.get_drawings()) == 1
    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage > 0.10
    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_page_border_alone_is_ignored():
    doc, page = _text_page()
    page.draw_rect(pymupdf.Rect(10, 10, 590, 790))

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage == 0.0
    assert complexity.needs_ocr is False
    doc.close()


def test_rule_counter_counts_rects_within_one_path():
    """Shared cell edges count per rectangle, so a one-path table needs no find_tables()."""
    from src.parsing.complexity import _cluster_positions, _collect_rule_positions

    doc, page = _new_page()
    shape = page.new_shape()
    for r in range(4):
        for col in range(3):
            shape.draw_rect(
                pymupdf.Rect(60 + col * 150, 300 + r * 30, 210 + col * 150, 330 + r * 30)
            )
    shape.finish(color=(0, 0, 0))
    shape.commit()

    h_ys, v_xs = _collect_rule_positions(page.get_drawings())

    assert len(_cluster_positions(h_ys)) >= 3
    assert len(_cluster_positions(v_xs)) >= 3
    doc.close()


def _ruled_table(page, x0=60, y0=120, rows=4, cols=3, w=150, h=25):
    for r in range(rows + 1):
        page.draw_line(pymupdf.Point(x0, y0 + r * h), pymupdf.Point(x0 + cols * w, y0 + r * h))
    for c in range(cols + 1):
        page.draw_line(pymupdf.Point(x0 + c * w, y0), pymupdf.Point(x0 + c * w, y0 + rows * h))
    for r in range(rows):
        for c in range(cols):
            page.insert_text(pymupdf.Point(x0 + 6 + c * w, y0 + 17 + r * h), f"cell {r}{c}")


def _line_chart(page, y_top=330, y_axis=700):
    page.draw_line(pymupdf.Point(80, y_axis), pymupdf.Point(540, y_axis))
    page.draw_line(pymupdf.Point(80, y_axis), pymupdf.Point(80, y_top))
    pts = [(80, 690), (150, 600), (220, 640), (290, 450), (360, 500), (430, 360), (500, 380)]
    for a, b in zip(pts, pts[1:]):
        page.draw_line(pymupdf.Point(*a), pymupdf.Point(*b))


def test_table_does_not_hide_a_chart_on_the_same_page():
    """A ruled table and a separate chart on one page get both reasons."""
    doc, page = _new_page()
    _ruled_table(page)
    _line_chart(page)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" in complexity.reasons
    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_chart_gridlines_are_not_a_table():
    """Axes plus gridlines spread over the page must not count as a ruled table."""
    doc, page = _text_page(lines=4)
    for g in range(5):
        y = 650 - g * 80
        page.draw_line(pymupdf.Point(90, y), pymupdf.Point(540, y), color=(0.8, 0.8, 0.8))
    page.draw_line(pymupdf.Point(90, 650), pymupdf.Point(90, 300))
    page.draw_line(pymupdf.Point(540, 650), pymupdf.Point(540, 300))
    page.draw_line(pymupdf.Point(315, 650), pymupdf.Point(315, 300))
    pts = [(90, 620), (180, 560), (270, 590), (360, 420), (450, 470), (540, 330)]
    for a, b in zip(pts, pts[1:]):
        page.draw_line(pymupdf.Point(*a), pymupdf.Point(*b), color=(0.8, 0.1, 0.1))

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_small_drawn_sketch_is_a_vector_graphic():
    """One curved illustration under 10% of the page still reaches the figure lane."""
    doc, page = _text_page()
    shape = page.new_shape()
    for k in range(8):
        shape.draw_bezier(
            pymupdf.Point(200 + k * 15, 340),
            pymupdf.Point(220 + k * 15, 300),
            pymupdf.Point(260 + k * 15, 480),
            pymupdf.Point(280 + k * 15, 460),
        )
    shape.finish(color=(0, 0, 0))
    shape.commit()

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage < 0.10
    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_text_on_tinted_bands_is_digital():
    """Full-width tinted panels behind text are layout, not a table or a figure."""
    doc, page = _new_page()
    page.draw_rect(pymupdf.Rect(0, 60, 600, 470), color=None, fill=(0.9, 0.95, 0.95))
    page.draw_rect(pymupdf.Rect(0, 470, 600, 520), color=None, fill=(0.5, 0.8, 0.8))
    page.draw_rect(pymupdf.Rect(0, 600, 600, 800), color=None, fill=(0.9, 0.95, 0.95))
    for i in range(20):
        page.insert_text(pymupdf.Point(30, 80 + i * 19), _LINE + " " + _LINE[:20])
    for i in range(2):
        page.insert_text(pymupdf.Point(30, 490 + i * 19), _LINE)
    for i in range(10):
        page.insert_text(pymupdf.Point(30, 620 + i * 18), _LINE + " " + _LINE[:20])

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" not in complexity.reasons
    assert "vector-graphic" not in complexity.reasons
    doc.close()


def test_dense_table_is_distinguished_from_compact_table():
    """Large multi-row financial tables emit dense-vector-table; small tables stay vector-table."""
    doc, page = _new_page()
    _ruled_table(page, rows=16, cols=4, w=110, h=30)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "dense-vector-table" in complexity.reasons
    assert "vector-table" not in complexity.reasons
    doc.close()


def test_horizontal_rule_table_without_clusters_is_still_detected():
    """Tables with only spaced horizontal rules (0 drawing clusters) still run find_tables()."""
    doc, page = _new_page()
    # Top rule and header separator, spaced apart so cluster_drawings() returns []
    page.draw_line(pymupdf.Point(50, 80), pymupdf.Point(550, 80), color=(0, 0, 0))
    page.draw_line(pymupdf.Point(50, 115), pymupdf.Point(550, 115), color=(0, 0, 0))
    page.draw_line(pymupdf.Point(50, 260), pymupdf.Point(550, 260), color=(0, 0, 0))
    headers = ("Class", "Symbol", "Exchange")
    for col, text in enumerate(headers):
        page.insert_text(pymupdf.Point(60 + col * 160, 102), text, fontsize=10)
    for row in range(4):
        y = 140 + row * 24
        for col, text in enumerate((f"Stock {row}", f"SYM{row}", "NASDAQ")):
            page.insert_text(pymupdf.Point(60 + col * 160, y), text, fontsize=10)

    complexity = analyze_page_complexity(page, page_number=0)

    assert "vector-table" in complexity.reasons
    doc.close()


def test_fragmented_drawn_diagrams_trigger_vector_graphic():
    """Multiple small non-box drawing clusters totaling >= 3% of the page emit vector-graphic."""
    doc, page = _text_page(lines=4)
    # 12 separated 50x45 diagonal polygons (~5.6% total page area, each < 0.6%)
    for row in range(3):
        for col in range(4):
            x0 = 60 + col * 130
            y0 = 260 + row * 120
            shape = page.new_shape()
            shape.draw_polyline(
                [
                    (x0, y0 + 22),
                    (x0 + 25, y0),
                    (x0 + 50, y0 + 22),
                    (x0 + 25, y0 + 45),
                    (x0, y0 + 22),
                ]
            )
            shape.finish(color=(0, 0, 0))
            shape.commit()

    complexity = analyze_page_complexity(page, page_number=0)

    assert complexity.vg_coverage < 0.10
    assert "vector-graphic" in complexity.reasons
    doc.close()


def test_sparse_text_splits_into_raster_and_vector():
    doc_r, page_r = _new_page()
    page_r.insert_text(pymupdf.Point(50, 50), "Slide title with brief subtitle text.")
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 200, 200))
    page_r.insert_image(pymupdf.Rect(50, 100, 500, 500), pixmap=pix)
    c_r = analyze_page_complexity(page_r, page_number=0)
    assert "sparse-raster" in c_r.reasons
    doc_r.close()

    doc_v, page_v = _new_page()
    page_v.insert_text(pymupdf.Point(50, 50), "Architecture slide title text here.")
    _line_chart(page_v, y_top=150, y_axis=650)
    c_v = analyze_page_complexity(page_v, page_number=0)
    assert "sparse-vector" in c_v.reasons
    doc_v.close()
