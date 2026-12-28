"""Resolve existing ATX headings against page-local PDF outline and typography."""

import re
from collections import defaultdict
from dataclasses import dataclass, field

import pymupdf

Style = tuple[str, float, int]
_HEADING = re.compile(r"^(#{1,6})[ \t]+(.+?)\s*$")
_FENCE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})")
_NUMBER = re.compile(r"^(\d{1,3}(?:\.\d{1,3})*)\.?\s+")


def key(text: str) -> str:
    return " ".join(text.strip().strip("*_").casefold().split())


@dataclass
class HeadingIndex:
    outline: dict[tuple[int, str], int] = field(default_factory=dict)
    styles: dict[tuple[int, str], Style | None] = field(default_factory=dict)

    @classmethod
    def read(cls, doc: pymupdf.Document):
        index = cls()
        try:
            for level, title, page in doc.get_toc():
                if 1 <= level <= 6 and page > 0:
                    ident = (page - 1, key(title))
                    index.outline[ident] = level if index.outline.get(ident, level) == level else 0
        except (RuntimeError, ValueError, TypeError, IndexError):
            # Broken outline entries must not prevent text extraction.
            index.outline.clear()
        return index

    def collect(self, page: int, blocks: list[dict]) -> None:
        for block in blocks:
            for line in block.get("lines", ()):
                spans = line.get("spans", ())
                if not spans:
                    continue
                text = key("".join(s["text"] for s in spans))
                if not text or len(text) > 180:
                    continue
                ident = (page, text)
                if ident not in self.outline and not _NUMBER.match(text):
                    continue
                styles = {
                    (s["font"], round(s["size"], 1), s["flags"]) for s in spans if s["text"].strip()
                }
                self.styles[ident] = (
                    styles.pop() if len(styles) == 1 and ident not in self.styles else None
                )

    def normalize(self, pages: dict[int, str]) -> int:
        """Only rewrite the marker. Never create new headings or change prose."""
        entries = []
        anchors = defaultdict(set)
        numbered = defaultdict(set)
        for page, md in pages.items():
            fence = ""
            math = False
            for line_no, line in enumerate(md.splitlines(keepends=True)):
                if fence:
                    if re.fullmatch(r" {0,3}" + fence[0] + "{" + str(len(fence)) + r",}\s*", line):
                        fence = ""
                    continue
                if line.strip() == "$$":
                    math = not math
                    continue
                if math:
                    continue
                if marker := _FENCE.match(line):
                    fence = marker[1]
                    continue
                match = _HEADING.match(line)
                if not match:
                    continue
                title = key(match[2])
                ident = (page, title)
                style = self.styles.get(ident)
                if not style:
                    continue
                level = self.outline.get(ident)
                number = _NUMBER.match(title)
                group = (style, number[1].count(".")) if number else None
                if level and group:
                    anchors[group].add(level)
                    numbered[group].add(page)
                entries.append((page, line_no, len(match[1]), level, group))
        edits = {}
        count = 0
        for page, line_no, old, level, group in entries:
            # Without an exact bookmark, require two independent matching
            # numbered outline examples with a unanimous depth.
            if level is None and group and len(numbered[group]) >= 2 and len(anchors[group]) == 1:
                level = next(iter(anchors[group]))
            if not level or old == level:
                continue
            if page not in edits:
                edits[page] = pages[page].splitlines(keepends=True)
            lines = edits[page]
            lines[line_no] = "#" * level + lines[line_no][old:]
            count += 1
        for page, lines in edits.items():
            pages[page] = "".join(lines)
        return count
