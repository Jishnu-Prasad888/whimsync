import io

import pymupdf
import pytest
from PIL import Image

from src.config import settings
from src.parsing.engine import ParsingEngine
from src.parsing.strategies.balanced_v2 import BalancedV2ParsingStrategy
from src.schemas.parsing import FigureDescription, ParseOptions, ParseTier
from src.services.llamaparse_service import LlamaParseResult, LlamaParseService
from src.services.vlm_service import VLMService

BODY = (
    "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
    "retrieval and atomic status transitions across tenants and namespaces."
)


def _png(size: int = 300) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (size, size), (30, 120, 200)).save(buf, format="PNG")
    return buf.getvalue()


def _make_pdf(path) -> None:
    """p1 clean text, p2 ruled table, p3 text + photo, p4 empty."""
    doc = pymupdf.open()
    p1 = doc.new_page(width=600, height=800)
    for i in range(8):
        p1.insert_text((50, 80 + i * 20), BODY[:90], fontsize=10)

    p2 = doc.new_page(width=600, height=800)
    p2.insert_text((50, 80), "Quarterly table", fontsize=14)
    shape = p2.new_shape()
    for k in range(5):
        shape.draw_line((50, 120 + k * 40), (550, 120 + k * 40))
        shape.draw_line((50 + k * 125, 120), (50 + k * 125, 280))
    shape.finish(color=(0, 0, 0), width=1)
    shape.commit()
    for r in range(4):
        for c in range(4):
            p2.insert_text((60 + c * 125, 145 + r * 40), f"r{r}c{c}", fontsize=9)

    p3 = doc.new_page(width=600, height=800)
    for i in range(6):
        p3.insert_text((50, 60 + i * 18), BODY[:90], fontsize=10)
    p3.insert_image(pymupdf.Rect(150, 200, 450, 500), stream=_png())
    p3.insert_text((150, 520), "Figure 1: Ingestion pipeline overview.", fontsize=10)

    doc.new_page(width=600, height=800)
    doc.save(str(path))
    doc.close()


class Calls:
    def __init__(self):
        self.lp_pages: list[list[int]] = []
        self.full_page: list[str] = []
        self.figures: list[str] = []


@pytest.fixture
def pdf(tmp_path):
    path = tmp_path / "mixed.pdf"
    _make_pdf(path)
    return path


@pytest.fixture
def calls(monkeypatch):
    """Fake LlamaParse + Gemini, patched on the classes (never on the shared instances)."""
    c = Calls()
    c.lp_fail: set[int] = set()
    c.vlm_text = "# VLM transcription"
    c.decorative: set[str] = set()

    async def parse_pages(self, pdf_path, pages):
        c.lp_pages.append(list(pages))
        ok = {i: f"# LP page {i + 1}\n\n![chart](img_{i}.png)\n\nLP body {i + 1}" for i in pages}
        failed = [i for i in pages if i in c.lp_fail]
        return LlamaParseResult(
            pages={i: t for i, t in ok.items() if i not in c.lp_fail}, failed=failed, jobs=1
        )

    async def process_image(self, image_path, prompt_type="full_page_scan"):
        c.full_page.append(image_path.name)
        return c.vlm_text

    async def describe_figures(self, crops):
        c.figures.extend(cr.id for cr in crops)
        return {
            cr.id: FigureDescription(
                id=cr.id,
                decorative=cr.id in c.decorative,
                kind="diagram",
                description=f"A diagram for {cr.id}.",
                text_in_image="Ingest -> Parse",
            )
            for cr in crops
        }

    monkeypatch.setattr(LlamaParseService, "is_available", lambda self: True)
    monkeypatch.setattr(LlamaParseService, "parse_pages", parse_pages)
    monkeypatch.setattr(VLMService, "is_available", lambda self: True)
    monkeypatch.setattr(VLMService, "process_image", process_image)
    monkeypatch.setattr(VLMService, "describe_figures", describe_figures)
    monkeypatch.setattr(settings, "PARSE_FIGURE_TEXT_ENGINE", "llamaparse")
    monkeypatch.setattr(settings, "PARSE_ROUTE_POLICY", None)
    monkeypatch.setattr(settings, "PARSE_MAX_PAID_PAGES", 0)
    monkeypatch.setattr(settings, "PARSE_MAX_CROPS", 0)
    return c


async def _parse(pdf, tmp_path, options=None):
    doc = pymupdf.open(str(pdf))
    try:
        return await BalancedV2ParsingStrategy().parse(doc, pdf, tmp_path, options)
    finally:
        doc.close()


async def test_routes_each_page_and_appends_figures(pdf, tmp_path, calls):
    result = await _parse(pdf, tmp_path)
    md = result.markdown
    meta = result.metadata

    assert meta["strategy"] == "router_v2"
    assert meta["pages_by_source"] == {"pymupdf": [0], "llamaparse": [1, 2], "gemini": []}
    assert calls.lp_pages == [[1, 2]]
    assert calls.full_page == []
    assert calls.figures == ["p3_c1"]

    # Page order kept; LlamaParse image placeholders stripped.
    assert md.index("Whimsync is an agentic") < md.index("LP page 2") < md.index("LP page 3")
    assert "![chart]" not in md
    # Figure block after page 3's text, with caption and transcribed text.
    assert md.index("LP body 3") < md.index("**Figure (diagram), page 3**")
    assert "Figure 1: Ingestion pipeline overview." in md
    assert "Text in image: Ingest -> Parse" in md

    assert meta["crops_sent"] == 1 and meta["crops_described"] == 1
    assert meta["est_llamaparse_cost_usd"] == pytest.approx(2 * settings.LLAMAPARSE_COST_PER_PAGE)
    assert meta["est_image_tokens"] > 0


async def test_pymupdf_figure_engine_keeps_figure_pages_free(pdf, tmp_path, calls, monkeypatch):
    monkeypatch.setattr(settings, "PARSE_FIGURE_TEXT_ENGINE", "pymupdf")

    result = await _parse(pdf, tmp_path)

    assert result.metadata["pages_by_source"]["llamaparse"] == [1]
    assert 2 in result.metadata["pages_by_source"]["pymupdf"]
    assert "**Figure (diagram), page 3**" in result.markdown


async def test_tenant_opt_out_falls_back_to_full_page_vlm(pdf, tmp_path, calls):
    result = await _parse(pdf, tmp_path, ParseOptions(allow_llamaparse=False))

    assert calls.lp_pages == [[]]  # the lane runs with no pages, so nothing is sent
    assert result.metadata["llamaparse_enabled"] is False
    assert result.metadata["pages_by_source"]["gemini"] == [1, 2]
    assert sorted(calls.full_page) == ["page_2.png", "page_3.png"]


async def test_llamaparse_failure_falls_back_to_vlm_then_digital(pdf, tmp_path, calls):
    calls.lp_fail = {1}

    result = await _parse(pdf, tmp_path)
    assert result.metadata["pages_by_source"]["gemini"] == [1]
    assert result.metadata["llamaparse_failed_pages"] == [1]

    calls.vlm_text = ""  # Gemini fails too
    result = await _parse(pdf, tmp_path)
    assert 1 in result.metadata["pages_by_source"]["pymupdf"]
    assert "r0c0" in result.markdown


async def test_cost_guard_caps_paid_pages_and_crops(pdf, tmp_path, calls, monkeypatch):
    monkeypatch.setattr(settings, "PARSE_MAX_PAID_PAGES", 1)

    result = await _parse(pdf, tmp_path)

    assert calls.lp_pages == [[1]]
    assert result.metadata["cost_guard_degraded_pages"] == [2]
    assert 2 in result.metadata["pages_by_source"]["pymupdf"]


async def test_decorative_figures_are_dropped(pdf, tmp_path, calls):
    calls.decorative = {"p3_c1"}

    result = await _parse(pdf, tmp_path)

    assert "**Figure" not in result.markdown
    assert result.metadata["crops_decorative"] == 1


async def test_engine_uses_v2_for_balanced_only_when_flag_is_on(pdf, tmp_path, calls, monkeypatch):
    engine = ParsingEngine()

    monkeypatch.setattr(settings, "PARSE_ROUTER_V2", True)
    v2 = await engine.parse(pdf, tmp_path, ParseTier.BALANCED)
    assert v2.metadata["strategy"] == "router_v2"

    monkeypatch.setattr(settings, "PARSE_ROUTER_V2", False)
    v1 = await engine.parse(pdf, tmp_path, ParseTier.BALANCED)
    assert v1.metadata["strategy"] == "hybrid_balanced"


class FakeStorage:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.fail_reads = False

    def install(self, monkeypatch):
        from src.services.storage_service import StorageService

        store = self

        def download_bytes(self, key):
            if store.fail_reads:
                raise RuntimeError("storage down")
            return store.objects.get(key)

        def upload_bytes(self, data, key, content_type=None):
            store.objects[key] = data
            return key

        monkeypatch.setattr(StorageService, "download_bytes", download_bytes)
        monkeypatch.setattr(StorageService, "upload_bytes", upload_bytes)
        return self


async def test_llamaparse_results_are_cached_per_ingestion(pdf, tmp_path, calls, monkeypatch):
    storage = FakeStorage().install(monkeypatch)
    options = ParseOptions(cache_prefix="uploads/t1/default/ing-1")

    first = await _parse(pdf, tmp_path, options)
    retry = await _parse(pdf, tmp_path, options)

    assert sorted(k for k in storage.objects if "/llamaparse/" in k) == [
        "uploads/t1/default/ing-1/llamaparse/cost_effective-latest/page_2.md",
        "uploads/t1/default/ing-1/llamaparse/cost_effective-latest/page_3.md",
    ]
    figure_keys = [k for k in storage.objects if "/figures/" in k]
    assert len(figure_keys) == 1 and figure_keys[0].endswith(".json")
    assert calls.lp_pages == [[1, 2], []]  # the retry sent nothing to LlamaParse
    assert calls.figures == ["p3_c1"]  # ...and re-described no figures
    assert retry.metadata["crops_cached"] == 1
    assert retry.markdown == first.markdown
    assert retry.metadata["llamaparse_cached_pages"] == 2
    assert retry.metadata["est_llamaparse_cost_usd"] == 0
    assert first.metadata["llamaparse_cached_pages"] == 0


async def test_cache_errors_never_fail_the_parse(pdf, tmp_path, calls, monkeypatch):
    storage = FakeStorage().install(monkeypatch)
    storage.fail_reads = True

    result = await _parse(pdf, tmp_path, ParseOptions(cache_prefix="uploads/t1/default/ing-2"))

    assert calls.lp_pages == [[1, 2]]
    assert result.metadata["pages_by_source"]["llamaparse"] == [1, 2]


def test_llamaparse_table_padding_is_compacted():
    from src.parsing.strategies.balanced_v2 import _clean_llamaparse

    md = (
        "Intro ![img](page_1.jpg)\n\n"
        "| LISTA A        | O | LISTA B      |\n"
        "| -------------- | - | :----------: |\n"
        "| 1. Pasaporte   |   | 1. Licencia  |\n"
        "| 2. Tarjeta     | - | -            |\n\n"
        "```\n|  keep   |  code |\n```"
    )
    assert _clean_llamaparse(md) == (
        "Intro \n\n"
        "| LISTA A | O | LISTA B |\n"
        "| --- | --- | :---: |\n"
        "| 1. Pasaporte |  | 1. Licencia |\n"
        "| 2. Tarjeta | - | - |\n\n"
        "```\n|  keep   |  code |\n```"
    )
