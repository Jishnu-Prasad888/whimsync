"""The layout shortcut must preserve page decisions and never cross document boundaries."""

import pymupdf
import pytest

from src.parsing import layout_document
from src.parsing.layout_document import LayoutDocument


@pytest.fixture
def pdf(tmp_path):
    path = tmp_path / "layout.pdf"
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((72, 72), "Original page")
        doc.new_page().set_rotation(90)
        doc.save(path)
    return str(path)


@pytest.fixture
def calls(monkeypatch):
    seen = []

    def infer(page, **options):
        seen.append((page.number, options))
        page.layout_information = [
            {"group_bbox": [0, 1, 2, 3], "class_name": "table", "table_grid": len(seen)}
        ]

    monkeypatch.setattr(pymupdf.Page, "get_layout", infer)
    return seen


def test_raw_prediction_is_consumed_once_per_document(pdf, calls):
    with LayoutDocument(pdf) as doc, LayoutDocument(pdf) as other:
        page = doc[0]
        page.get_layout()
        assert page.layout_information == [[0, 1, 2, 3, "table"]]
        other[0].get_layout(return_raw=True)
        fresh = doc[0]
        fresh.get_layout(return_raw=True)
        assert fresh.layout_information[0]["table_grid"] == 1
        assert doc.layout_hits == 1 and other.layout_hits == 0
        doc[0].get_layout(return_raw=True)
        assert len(calls) == 3


def test_changed_contents_rotation_and_custom_options_bypass_reuse(pdf, calls):
    with LayoutDocument(pdf) as doc:
        doc[0].get_layout()
        doc[0].insert_text((72, 128), "Added by OCR")
        doc[0].get_layout(return_raw=True)
        doc[1].get_layout()
        doc[1].get_layout(return_raw=True)
        doc[0].get_layout()
        doc[0].get_layout(return_raw=True, edge_threshold=0.2)
        doc.finish_layout_reuse()
        doc[0].get_layout(return_raw=True)
        assert len(calls) == 7
        assert doc.layout_hits == 0


def test_cache_limit_falls_back_to_original_call(pdf, calls, monkeypatch):
    monkeypatch.setattr(layout_document, "_MAX_CACHED_PAGES", 0)
    with LayoutDocument(pdf) as doc:
        doc[0].get_layout()
        assert calls == [(0, {})]


def test_actual_layout_matches_native_boxes(pdf):
    with pymupdf.open(pdf) as original, LayoutDocument(pdf) as optimized:
        before, after = original[0], optimized[0]
        before.get_layout()
        after.get_layout()
        assert before.layout_information == after.layout_information
        optimized[0].get_layout(return_raw=True)
        assert optimized.layout_hits == 1
