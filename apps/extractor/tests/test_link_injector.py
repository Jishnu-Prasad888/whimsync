import pymupdf

from src.parsing.link_injector import inject_links_inline


def test_link_injection_with_hyperlink():
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)

    # Insert text and add a link annotation
    rect = pymupdf.Rect(45, 45, 300, 80)
    page.insert_text(pymupdf.Point(50, 65), "Visit Whimsync for details")
    page.insert_link(
        {
            "kind": pymupdf.LINK_URI,
            "from": rect,
            "uri": "https://whimsync.io",
        }
    )

    # Save to bytes and reload so PyMuPDF builds internal annotation and word structures
    pdf_bytes = doc.tobytes()
    doc.close()
    reloaded_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    page = reloaded_doc[0]

    markdown_input = "Visit Whimsync for details and documentation."
    injected_md = inject_links_inline(page, markdown_input)

    assert (
        "[Visit Whimsync](https://whimsync.io)" in injected_md
        or "[Whimsync](https://whimsync.io)" in injected_md
        or "https://whimsync.io" in injected_md
    )
    reloaded_doc.close()


def test_link_injection_no_links():
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    page.insert_text(pymupdf.Point(50, 65), "Plain digital text without links.")

    markdown_input = "Plain digital text without links."
    result = inject_links_inline(page, markdown_input)

    assert result == markdown_input
    doc.close()


def _reload(doc: pymupdf.Document) -> pymupdf.Document:
    pdf_bytes = doc.tobytes()
    doc.close()
    return pymupdf.open(stream=pdf_bytes, filetype="pdf")


def _add_uri(page: pymupdf.Page, rect: pymupdf.Rect, uri: str) -> None:
    page.insert_link({"kind": pymupdf.LINK_URI, "from": rect, "uri": uri})


def _word_rects(page: pymupdf.Page, text: str) -> list[pymupdf.Rect]:
    words = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))
    return [pymupdf.Rect(w[:4]) for w in words if w[4] == text]


REPEATED_ANCHOR_SENTENCES = [
    "Docs for version one are archived.",
    "Docs are also mirrored offline.",
    "Docs for version two are current.",
]


def _repeated_anchor_page() -> pymupdf.Document:
    """Three "Docs" occurrences on the page; only the first and third are links."""
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    for i, sentence in enumerate(REPEATED_ANCHOR_SENTENCES):
        page.insert_text(pymupdf.Point(50, 65 + 15 * i), sentence)
    doc = _reload(doc)
    page = doc[0]

    first, _, third = _word_rects(page, "Docs")
    _add_uri(page, first, "https://docs.example.com/v1")
    _add_uri(page, third, "https://docs.example.com/v2")
    return _reload(doc)


def test_repeated_anchor_text_links_the_annotated_occurrence():
    doc = _repeated_anchor_page()

    result = inject_links_inline(doc[0], " ".join(REPEATED_ANCHOR_SENTENCES))

    assert result == (
        "[Docs](https://docs.example.com/v1) for version one are archived. "
        "Docs are also mirrored offline. "
        "[Docs](https://docs.example.com/v2) for version two are current."
    )
    doc.close()


def test_repeated_anchor_text_uses_context_when_markdown_drops_an_occurrence():
    """The Markdown lost the unlinked occurrence, so ordinals no longer line up."""
    doc = _repeated_anchor_page()

    md = "Docs for version one are archived.\n\nDocs for version two are current."
    result = inject_links_inline(doc[0], md)

    assert result == (
        "[Docs](https://docs.example.com/v1) for version one are archived.\n\n"
        "[Docs](https://docs.example.com/v2) for version two are current."
    )
    doc.close()


def test_repeated_anchor_text_uses_context_when_markdown_reorders_text():
    doc = _repeated_anchor_page()

    md = (
        "Docs for version two are current. "
        "Docs are also mirrored offline. "
        "Docs for version one are archived."
    )
    result = inject_links_inline(doc[0], md)

    assert result == (
        "[Docs](https://docs.example.com/v2) for version two are current. "
        "Docs are also mirrored offline. "
        "[Docs](https://docs.example.com/v1) for version one are archived."
    )
    doc.close()


def test_repeated_anchor_text_missing_linked_occurrence_does_not_steal_match():
    """The first link's sentence is missing; it must not take the second link's match."""
    doc = _repeated_anchor_page()

    md = "Docs are also mirrored offline.\n\nDocs for version two are current."
    result = inject_links_inline(doc[0], md)

    assert "[Docs](https://docs.example.com/v2) for version two are current." in result
    doc.close()
