"""What each tier reports when a document, or the service reading it, fails."""

import pymupdf
import pytest

from src.parsing.engine import ParsingEngine
from src.utils.errors import UnparseableDocumentError

TIERS = ["balanced", "max"]
TEXT = "Readable digital text on this page, long enough to count as a text layer. " * 3


def _add_text(doc):
    page = doc.new_page(width=600, height=800)
    for i in range(12):
        page.insert_textbox(pymupdf.Rect(40, 80 + i * 50, 560, 130 + i * 50), TEXT, fontsize=10)


def _save(doc, path, **kwargs):
    doc.save(str(path), **kwargs)
    doc.close()
    return path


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
