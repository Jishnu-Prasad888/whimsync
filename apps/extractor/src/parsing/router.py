"""
Per-page routing for parse router v2.

Every page answers two independent questions:

1. Where does its text and structure come from? (``TextEngine``)
2. Which visual regions need a VLM description? (``Visual``)

Each complexity reason maps to one text engine and zero or more visual jobs.
Reasons on the same page combine as: text engine = the highest level, visual
jobs = the union. Nothing else is special-cased.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from enum import Flag, IntEnum, StrEnum, auto
from typing import TYPE_CHECKING

from ..schemas.parsing import PageComplexity
from ..utils.logger import get_logger

if TYPE_CHECKING:
    from .crops import Crop

logger = get_logger("parse_router")


class TextEngine(IntEnum):
    """Where a page's text comes from. Higher wins when reasons combine."""

    NONE = 0  # empty page, nothing to extract
    PYMUPDF = 1  # clean digital text, free
    LLAMAPARSE = 2  # complex text/structure, paid per page


class Visual(Flag):
    """Figure regions to crop and describe with the VLM. Union when reasons combine."""

    NONE = 0
    RASTER_CROPS = auto()  # embedded raster images
    VECTOR_CROPS = auto()  # vector drawing clusters (charts, diagrams)


class PolicyEngine(StrEnum):
    """Text engine as written in the policy; FIGURE resolves to the configured figure engine."""

    NONE = "none"
    PYMUPDF = "pymupdf"
    LLAMAPARSE = "llamaparse"
    FIGURE = "figure"


_VISUAL_NAMES = {"raster": Visual.RASTER_CROPS, "vector": Visual.VECTOR_CROPS}
_ENGINE_NAMES = {
    "none": TextEngine.NONE,
    "pymupdf": TextEngine.PYMUPDF,
    "llamaparse": TextEngine.LLAMAPARSE,
}

BOTH_CROPS = Visual.RASTER_CROPS | Visual.VECTOR_CROPS

DEFAULT_REASON_POLICY: dict[str, tuple[PolicyEngine, Visual]] = {
    # Nothing to parse.
    "empty": (PolicyEngine.NONE, Visual.NONE),
    # Text layer is unreliable, so the page has to be read visually.
    "garbled": (PolicyEngine.LLAMAPARSE, Visual.NONE),
    # The page is the image; cropping would just re-send the page.
    "scanned": (PolicyEngine.LLAMAPARSE, Visual.NONE),
    # Tiled scans / outlined text: read what can be read, describe large figures.
    "no-text": (PolicyEngine.LLAMAPARSE, BOTH_CROPS),
    # Little text, lots of imagery (slides, infographics).
    "sparse-text": (PolicyEngine.LLAMAPARSE, BOTH_CROPS),
    # Table structure is LlamaParse's strength.
    "vector-table": (PolicyEngine.LLAMAPARSE, Visual.NONE),
    # Charts / diagrams that digital extraction drops.
    "vector-graphic": (PolicyEngine.FIGURE, Visual.VECTOR_CROPS),
    # Photos, screenshots, figures.
    "embedded-images": (PolicyEngine.FIGURE, Visual.RASTER_CROPS),
}

# A reason the policy does not know (a newer classifier) is routed conservatively.
_UNKNOWN_REASON_ROUTE = (PolicyEngine.LLAMAPARSE, Visual.NONE)


@dataclass
class PagePlan:
    page_number: int  # 0-indexed
    reasons: list[str]
    text_engine: TextEngine
    visual: Visual
    crops: list[Crop] = field(default_factory=list)  # filled by the crop stage


def parse_text_engine(name: str) -> TextEngine:
    """Parse a configured engine name ("none" | "pymupdf" | "llamaparse")."""
    try:
        return _ENGINE_NAMES[name.strip().lower()]
    except KeyError:
        raise ValueError(
            f"Unknown text engine {name!r}; expected one of {sorted(_ENGINE_NAMES)}"
        ) from None


def load_reason_policy(overrides_json: str | None) -> dict[str, tuple[PolicyEngine, Visual]]:
    """
    Default policy with optional JSON overrides merged over it. Each override is
    ``{"<reason>": {"text_engine": "...", "visual": ["raster", "vector"]}}``; a
    missing key keeps the default for that field.
    """
    policy = dict(DEFAULT_REASON_POLICY)
    if not overrides_json or not overrides_json.strip():
        return policy

    try:
        overrides = json.loads(overrides_json)
    except json.JSONDecodeError as e:
        raise ValueError(f"PARSE_ROUTE_POLICY is not valid JSON: {e}") from e
    if not isinstance(overrides, dict):
        raise ValueError("PARSE_ROUTE_POLICY must be a JSON object keyed by reason")

    for reason, spec in overrides.items():
        if not isinstance(spec, dict):
            raise ValueError(f"PARSE_ROUTE_POLICY[{reason!r}] must be an object")
        engine, visual = policy.get(reason, _UNKNOWN_REASON_ROUTE)
        if "text_engine" in spec:
            try:
                engine = PolicyEngine(str(spec["text_engine"]).lower())
            except ValueError:
                raise ValueError(
                    f"PARSE_ROUTE_POLICY[{reason!r}].text_engine must be one of "
                    f"{[e.value for e in PolicyEngine]}"
                ) from None
        if "visual" in spec:
            names = spec["visual"]
            if not isinstance(names, list):
                raise ValueError(f"PARSE_ROUTE_POLICY[{reason!r}].visual must be a list")
            visual = Visual.NONE
            for name in names:
                if name not in _VISUAL_NAMES:
                    raise ValueError(
                        f"PARSE_ROUTE_POLICY[{reason!r}].visual entries must be one of "
                        f"{sorted(_VISUAL_NAMES)}"
                    )
                visual |= _VISUAL_NAMES[name]
        policy[reason] = (engine, visual)
    return policy


def _resolve(engine: PolicyEngine, figure_engine: TextEngine) -> TextEngine:
    if engine is PolicyEngine.FIGURE:
        return figure_engine
    return _ENGINE_NAMES[engine.value]


def plan_page(
    c: PageComplexity,
    figure_engine: TextEngine,
    policy: dict[str, tuple[PolicyEngine, Visual]] | None = None,
) -> PagePlan:
    """Route one page: max text engine and union of visual jobs over its reasons."""
    if policy is None:
        policy = DEFAULT_REASON_POLICY

    # The classifier only emits "empty" on its own; an empty page needs nothing.
    if c.is_empty or "empty" in c.reasons:
        return PagePlan(c.page_number, list(c.reasons), TextEngine.NONE, Visual.NONE)
    if not c.reasons:
        return PagePlan(c.page_number, [], TextEngine.PYMUPDF, Visual.NONE)

    engine, visual = TextEngine.PYMUPDF, Visual.NONE
    for reason in c.reasons:
        route = policy.get(reason)
        if route is None:
            logger.warning(f"No route for complexity reason {reason!r}; using LlamaParse")
            route = _UNKNOWN_REASON_ROUTE
        reason_engine, reason_visual = route
        engine = max(engine, _resolve(reason_engine, figure_engine))
        visual |= reason_visual

    return PagePlan(c.page_number, list(c.reasons), engine, visual)
