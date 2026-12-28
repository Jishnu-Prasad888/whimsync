import pymupdf

from src.parsing.complexity import analyze_page_complexity
from src.parsing.headings import HeadingIndex


def test_document_outline_and_unanimous_numbered_peers():
    with pymupdf.open() as doc:
        for i in range(3):
            doc.new_page().insert_text((72, 100), f"{i + 1}. Methods", fontsize=18)
        doc.set_toc([[1, "Book", 1], [2, "1. Methods", 1], [2, "2. Methods", 2]])
        index = HeadingIndex.read(doc)
        for i, page in enumerate(doc):
            analyze_page_complexity(page, i, headings=index)
        pages = {0: "# **1. Methods**\n", 1: "## 2. Methods", 2: "#### 3. Methods\n\n# Else"}
        assert index.normalize(pages) == 2
        assert pages == {0: "## **1. Methods**\n", 1: "## 2. Methods", 2: "## 3. Methods\n\n# Else"}
        assert index.normalize(pages) == 0


def test_ambiguous_entries_code_math_and_tables_are_preserved():
    index = HeadingIndex(
        {(0, "notes"): 2, (0, "ambiguous"): 0},
        {(0, "notes"): ("Bold", 12, 1), (0, "ambiguous"): ("Bold", 12, 1)},
    )
    text = "~~~py\n# Notes\n~~~\n$$\n# Notes\n$$\n| # Notes |\n# Ambiguous\n> # Notes"
    pages = {0: text}
    assert index.normalize(pages) == 0
    assert pages[0] == text
