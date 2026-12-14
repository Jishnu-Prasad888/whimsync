"""What each tier reports when a document, or the service reading it, fails."""

import httpx
import pymupdf
import pytest
from google.genai import errors as genai_errors
from PIL import Image

from src.parsing.engine import ParsingEngine
from src.services.gemini_transport import create_client
from src.services.llamaparse_service import LlamaParseService
from src.services.vlm_retry import is_retryable
from src.services.vlm_service import VLMService
from src.utils.errors import UnparseableDocumentError
from src.utils.logger import redact_url

TIERS = ["balanced", "max"]
TEXT = "Readable digital text on this page, long enough to count as a text layer. " * 3


@pytest.fixture
def vlm(monkeypatch):
    """VLM whose answer per page is set by the test (None = the call failed)."""
    state = {"answer": None, "calls": []}

    async def process_image(self, image_path, model=None):
        state["calls"].append(image_path.name)
        return state["answer"]

    monkeypatch.setattr(LlamaParseService, "is_available", lambda self: False)
    monkeypatch.setattr(VLMService, "is_available", lambda self: True)
    monkeypatch.setattr(VLMService, "process_image", process_image)
    return state


def _add_scan(doc, tmp_path):
    image = tmp_path / "scan.png"
    Image.new("RGB", (600, 800), (250, 250, 250)).save(image)
    page = doc.new_page(width=600, height=800)
    page.insert_image(page.rect, filename=str(image))


def _add_text(doc):
    page = doc.new_page(width=600, height=800)
    for i in range(12):
        page.insert_textbox(pymupdf.Rect(40, 80 + i * 50, 560, 130 + i * 50), TEXT, fontsize=10)


def _save(doc, path, **kwargs):
    doc.save(str(path), **kwargs)
    doc.close()
    return path


@pytest.fixture
def scanned_pdf(tmp_path):
    doc = pymupdf.open()
    _add_scan(doc, tmp_path)
    return _save(doc, tmp_path / "scanned.pdf")


# ---- unreadable pages ----------------------------------------------------------


@pytest.mark.parametrize("tier", TIERS)
async def test_scanned_page_is_reported_when_the_vlm_fails(tier, vlm, scanned_pdf, tmp_path):
    parsed = await ParsingEngine().parse(scanned_pdf, tmp_path, tier)

    assert vlm["calls"]
    assert parsed.markdown == ""
    assert parsed.metadata["failed_pages"] == [0]


@pytest.mark.parametrize("tier", TIERS)
async def test_scanned_page_is_reported_without_any_vlm(
    tier, vlm, scanned_pdf, tmp_path, monkeypatch
):
    monkeypatch.setattr(VLMService, "is_available", lambda self: False)

    parsed = await ParsingEngine().parse(scanned_pdf, tmp_path, tier)

    assert parsed.metadata["failed_pages"] == [0]


@pytest.mark.parametrize("tier", TIERS)
async def test_scan_of_a_blank_sheet_is_not_a_failure(tier, vlm, scanned_pdf, tmp_path):
    vlm["answer"] = ""

    parsed = await ParsingEngine().parse(scanned_pdf, tmp_path, tier)

    assert parsed.markdown == ""
    assert parsed.metadata["failed_pages"] == []


@pytest.mark.parametrize("tier", TIERS)
async def test_failed_page_does_not_hide_the_readable_ones(tier, vlm, tmp_path):
    doc = pymupdf.open()
    _add_text(doc)
    _add_scan(doc, tmp_path)
    doc.new_page()  # blank pages are never failures
    pdf = _save(doc, tmp_path / "mixed.pdf")

    parsed = await ParsingEngine().parse(pdf, tmp_path, tier)

    assert "Readable digital text" in parsed.markdown
    assert parsed.metadata["failed_pages"] == [1]


# ---- Max tier routing ----------------------------------------------------------


async def test_max_tier_sends_dense_tables_to_the_vlm(vlm, tmp_path):
    vlm["answer"] = "| transcribed |"
    doc = pymupdf.open()
    page = doc.new_page()
    rows, cols = 30, 8
    for r in range(rows + 1):
        page.draw_line((40, 60 + r * 22), (40 + cols * 64, 60 + r * 22))
    for c in range(cols + 1):
        page.draw_line((40 + c * 64, 60), (40 + c * 64, 60 + rows * 22))
    for r in range(rows):
        for c in range(cols):
            page.insert_text((44 + c * 64, 75 + r * 22), f"val {r}-{c}xx", fontsize=10)
    pdf = _save(doc, tmp_path / "table.pdf")

    parsed = await ParsingEngine().parse(pdf, tmp_path, "max")

    assert parsed.metadata["vlm_pages"] == [0]
    assert parsed.markdown == "| transcribed |"


async def test_max_tier_still_reads_plain_text_digitally(vlm, tmp_path):
    doc = pymupdf.open()
    _add_text(doc)
    pdf = _save(doc, tmp_path / "text.pdf")

    parsed = await ParsingEngine().parse(pdf, tmp_path, "max")

    assert vlm["calls"] == []
    assert "Readable digital text" in parsed.markdown


# ---- unparseable documents -----------------------------------------------------


@pytest.mark.parametrize("tier", TIERS)
async def test_encrypted_pdf_is_unparseable(tier, tmp_path):
    doc = pymupdf.open()
    _add_text(doc)
    pdf = _save(
        doc,
        tmp_path / "locked.pdf",
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw="user",
        owner_pw="owner",
    )

    with pytest.raises(UnparseableDocumentError, match="password-protected"):
        await ParsingEngine().parse(pdf, tmp_path, tier)


@pytest.mark.parametrize("content", [b"", b"%PDF-1.4\n% junk\n%%EOF\n"])
async def test_corrupt_pdf_is_unparseable(content, tmp_path):
    pdf = tmp_path / "corrupt.pdf"
    pdf.write_bytes(content)

    with pytest.raises(UnparseableDocumentError) as exc_info:
        await ParsingEngine().parse(pdf, tmp_path)

    assert str(tmp_path) not in str(exc_info.value)


# ---- service errors ------------------------------------------------------------


@pytest.mark.parametrize(
    "error",
    [
        *(genai_errors.APIError(code, {}) for code in (408, 429, 500, 502, 503, 504)),
        httpx.ReadTimeout("The read operation timed out"),
        httpx.ConnectError("connection refused"),
        ConnectionResetError(104, "Connection reset by peer"),
        TimeoutError(),
        RuntimeError("503 UNAVAILABLE: model overloaded"),
    ],
    ids=repr,
)
def test_temporary_errors_are_retryable(error):
    assert is_retryable(error)


@pytest.mark.parametrize(
    "error",
    [
        # The message mentions a retryable code, but the status decides
        genai_errors.APIError(400, {"error": {"message": "max 429 tokens"}}),
        genai_errors.APIError(403, {}),
        genai_errors.APIError(404, {}),
        ValueError("bad argument"),
    ],
    ids=repr,
)
def test_permanent_errors_are_not_retryable(error):
    assert not is_retryable(error)


def test_gemini_client_has_a_request_timeout():
    client = create_client("test-key")
    assert client._api_client._http_options.timeout == 300_000


@pytest.mark.parametrize("body", ["<html>gateway</html>", "[]"])
async def test_invalid_llamaparse_response_falls_back(body, scanned_pdf):
    service = LlamaParseService(
        api_key="key",
        max_retries=0,
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, text=body)),
    )

    result = await service.parse_pages(scanned_pdf, [0])

    assert result.failed == [0]
    assert result.pages == {}


# ---- logging -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "logged"),
    [
        ("redis://localhost:6379", "redis://localhost:6379"),
        ("redis://:secret@host:6379/0", "redis://host:6379/0"),
        ("rediss://user:p%40ss@host:6380", "rediss://host:6380"),
        ("redis://host:6379?password=secret", "redis://host:6379"),
    ],
)
def test_redact_url_removes_credentials(url, logged):
    assert redact_url(url) == logged
