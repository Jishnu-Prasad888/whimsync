import re
from collections import defaultdict
from typing import Any

import pymupdf


def _extract_page_links(page: pymupdf.Page) -> list[dict[str, Any]]:
    """Extracts {text, uri, rect} for actionable links on the page."""
    links = []
    for link in page.get_links():
        rect = pymupdf.Rect(link["from"])
        kind = link.get("kind")
        target = None

        if kind == pymupdf.LINK_URI:
            target = link.get("uri")
        elif kind == pymupdf.LINK_GOTO:
            dest_page = link.get("page", -1)
            if dest_page >= 0:
                target = f"#page-{dest_page + 1}"
        elif kind == pymupdf.LINK_GOTOR:
            target = link.get("file") or link.get("uri")

        if not target:
            continue

        words = page.get_text("words")
        hits = []
        for w in words:
            wrect = pymupdf.Rect(w[:4])
            inter = wrect & rect
            if wrect.get_area() > 0 and inter.get_area() > 0.2 * wrect.get_area():
                hits.append(w)

        hits.sort(key=lambda w: (w[5], w[6], w[7]))
        text = re.sub(r"\s+", " ", " ".join(w[4] for w in hits)).strip()

        if text:
            links.append({"text": text, "uri": target, "rect": rect})

    links.sort(key=lambda item: (round(item["rect"].y0, 1), item["rect"].x0))
    return links


_CONTEXT_WORDS = 6
_TOKEN_RE = re.compile(r"\w+")


def _anchor_regex(text: str) -> re.Pattern[str] | None:
    """Matches the anchor words, tolerating whitespace and inline emphasis between them."""
    words = [re.escape(w) for w in text.split(" ") if w]
    if not words:
        return None
    try:
        return re.compile(r"[\s*_`]+".join(words))
    except re.error:
        return None


def _context(text: str, start: int, end: int) -> tuple[list[str], list[str]]:
    """Lowercased word tokens just before (nearest first) and just after a span."""
    before = [t.lower() for t in _TOKEN_RE.findall(text[max(0, start - 200) : start])]
    after = [t.lower() for t in _TOKEN_RE.findall(text[end : end + 200])]
    return before[::-1][:_CONTEXT_WORDS], after[:_CONTEXT_WORDS]


def _shared_prefix(a: list[str], b: list[str]) -> int:
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n


def _page_occurrences(page: pymupdf.Page, regex: re.Pattern[str]) -> list[dict[str, Any]]:
    """
    Every occurrence of the anchor in the page text (reading order), with the
    rect of the words it spans and the words surrounding it.
    """
    words = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))
    parts, spans, offset = [], [], 0
    for w in words:
        parts.append(w[4])
        spans.append((offset, offset + len(w[4]), pymupdf.Rect(w[:4])))
        offset += len(w[4]) + 1
    page_text = " ".join(parts)

    occurrences = []
    for m in regex.finditer(page_text):
        start, end = m.span()
        rect = pymupdf.Rect()
        for w_start, w_end, w_rect in spans:
            if w_start < end and w_end > start:
                rect |= w_rect
        before, after = _context(page_text, start, end)
        occurrences.append({"rect": rect, "before": before, "after": after})
    return occurrences


def _occurrence_for_link(link_rect: pymupdf.Rect, occurrences: list[dict[str, Any]]) -> int | None:
    """Index of the page occurrence the link annotation actually covers."""
    best, best_area = None, 0.0
    for idx, occ in enumerate(occurrences):
        area = (occ["rect"] & link_rect).get_area()
        if area > best_area:
            best, best_area = idx, area
    return best


def inject_links_inline(page: pymupdf.Page, md_text: str) -> str:
    """
    Injects markdown links [anchor text](uri) into generated Markdown text.

    When the anchor text occurs several times, each link is placed on the
    occurrence its annotation covers on the page: Markdown occurrences are
    matched to it by the words around it, then by its ordinal position among
    the page's occurrences. Never nests within existing markdown links.
    """
    links = _extract_page_links(page)
    if not links or not md_text.strip():
        return md_text

    grouped = defaultdict(list)
    for link in links:
        grouped[link["text"]].append(link)

    candidates = []
    for text, group in grouped.items():
        regex = _anchor_regex(text)
        if regex is None:
            continue

        matches = []
        for m in regex.finditer(md_text):
            start, end = m.span()
            before = md_text[:start]
            # Avoid wrapping if already inside a markdown link [ ... ]
            if before.count("[") > before.count("]"):
                continue
            matches.append((start, end, *_context(md_text, start, end)))
        if not matches:
            continue

        occurrences = _page_occurrences(page, regex)
        scale = len(matches) / len(occurrences) if occurrences else 1.0
        used: set[int] = set()
        for ordinal, link in enumerate(group):
            occ_idx = _occurrence_for_link(link["rect"], occurrences)
            if occ_idx is None:
                # Not locatable on the page: fall back to the link's rank in its group.
                occ, expected = None, float(ordinal)
            else:
                occ, expected = occurrences[occ_idx], occ_idx * scale

            best_key, best_idx = None, None
            for idx, (_, _, md_before, md_after) in enumerate(matches):
                if idx in used:
                    continue
                score = 0
                if occ is not None:
                    score = _shared_prefix(occ["before"], md_before) + _shared_prefix(
                        occ["after"], md_after
                    )
                key = (-score, abs(idx - expected), idx)
                if best_key is None or key < best_key:
                    best_key, best_idx = key, idx

            if best_idx is None:
                break
            used.add(best_idx)
            start, end = matches[best_idx][:2]
            candidates.append((start, end, link["uri"]))

    candidates.sort(key=lambda c: (c[0], -(c[1] - c[0])))

    selected = []
    last_end = -1
    for start, end, uri in candidates:
        if start >= last_end:
            selected.append((start, end, uri))
            last_end = end

    if not selected:
        return md_text

    out = []
    cursor = 0
    for start, end, uri in selected:
        out.append(md_text[cursor:start])
        out.append(f"[{md_text[start:end]}]({uri})")
        cursor = end
    out.append(md_text[cursor:])

    return "".join(out)
