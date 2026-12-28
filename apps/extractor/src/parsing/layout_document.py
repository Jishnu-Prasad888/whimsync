"""Reuse layout inference between table detection and digital Markdown extraction."""

import hashlib
from types import MethodType

import pymupdf

_MAX_CACHED_PAGES = 64


class LayoutDocument(pymupdf.Document):
    """Keep predictions local to one open PDF. Never change PyMuPDF's global hooks."""

    def __init__(self, filename: str):
        super().__init__(filename)
        self._layouts: dict[int, tuple[bytes, list[dict]]] = {}
        self.layout_hits = 0
        # The raw group representation is specific to the tested layout version.
        self._reuse = getattr(pymupdf, "__version__", None) == "1.28.2"

    def finish_layout_reuse(self) -> None:
        self._layouts.clear()
        self._reuse = False

    def load_page(self, page_id) -> pymupdf.Page:
        page = super().load_page(page_id)
        if not self._reuse or page.rotation or not hasattr(page, "get_layout"):
            return page
        page.get_layout = MethodType(_get_layout, page)
        return page

    def _page_layout(self, page: pymupdf.Page, kwargs: dict) -> None:
        # PyMuPDF4LLM requests the raw predictions, including table grids.
        # OCR can replace page contents after planning, invalidating the result.
        if kwargs == {"return_raw": True}:
            cached = self._layouts.pop(page.number, None)
            if cached and cached[0] == _fingerprint(page):
                page.layout_information = cached[1]
                self.layout_hits += 1
                return
        if kwargs or not self._reuse or len(self._layouts) >= _MAX_CACHED_PAGES:
            return pymupdf.Page.get_layout(page, **kwargs)

        # find_tables consumes only bounding boxes and class labels. The raw
        # form contains both, so the same inference can serve both consumers.
        pymupdf.Page.get_layout(page, return_raw=True)
        groups = getattr(page, "layout_information", None)
        if not isinstance(groups, list) or not all(
            isinstance(g, dict) and "group_bbox" in g and "class_name" in g for g in groups
        ):
            return pymupdf.Page.get_layout(page)
        page.layout_information = [[*g["group_bbox"], g["class_name"]] for g in groups]
        self._layouts[page.number] = (_fingerprint(page), groups)


def _get_layout(page: pymupdf.Page, **kwargs) -> None:
    # Only intercept the first call on each freshly loaded page.
    del page.get_layout
    return page.parent._page_layout(page, kwargs)


def _fingerprint(page: pymupdf.Page) -> bytes:
    return hashlib.sha256(page.read_contents()).digest()
