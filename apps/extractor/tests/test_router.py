import pytest

from src.parsing.router import (
    DEFAULT_REASON_POLICY,
    PolicyEngine,
    TextEngine,
    Visual,
    load_reason_policy,
    parse_text_engine,
    plan_page,
)
from src.schemas.parsing import PageComplexity

RASTER = Visual.RASTER_CROPS
VECTOR = Visual.VECTOR_CROPS
LP = TextEngine.LLAMAPARSE
PM = TextEngine.PYMUPDF


def _page(*reasons: str) -> PageComplexity:
    return PageComplexity(
        page_number=4,
        needs_ocr=bool(reasons),
        reasons=list(reasons),
        is_empty="empty" in reasons,
    )


@pytest.mark.parametrize(
    ("reasons", "engine", "visual"),
    [
        ((), PM, Visual.NONE),
        (("vector-table",), LP, Visual.NONE),
        (("embedded-images",), LP, RASTER),  # figure engine = LlamaParse
        (("vector-table", "embedded-images"), LP, RASTER),
        (("scanned",), LP, Visual.NONE),
        (("garbled", "embedded-images"), LP, RASTER),
        (("sparse-text", "vector-graphic", "embedded-images"), LP, RASTER | VECTOR),
        (("no-text", "vector-graphic"), LP, RASTER | VECTOR),
        (("empty",), TextEngine.NONE, Visual.NONE),
    ],
)
def test_plan_page_worked_examples(reasons, engine, visual):
    plan = plan_page(_page(*reasons), figure_engine=LP)

    assert plan.page_number == 4
    assert plan.reasons == list(reasons)
    assert plan.text_engine == engine
    assert plan.visual == visual
    assert plan.crops == []


@pytest.mark.parametrize(
    ("reasons", "engine", "visual"),
    [
        (("embedded-images",), PM, RASTER),
        (("vector-graphic",), PM, VECTOR),
        (("vector-graphic", "embedded-images"), PM, RASTER | VECTOR),
        # A reason with a fixed LlamaParse route still wins over the figure engine.
        (("garbled", "embedded-images"), LP, RASTER),
    ],
)
def test_plan_page_with_pymupdf_figure_engine(reasons, engine, visual):
    plan = plan_page(_page(*reasons), figure_engine=PM)

    assert plan.text_engine == engine
    assert plan.visual == visual


def test_empty_page_ignores_other_reasons():
    page = PageComplexity(page_number=0, needs_ocr=False, reasons=[], is_empty=True)

    plan = plan_page(page, figure_engine=LP)

    assert plan.text_engine == TextEngine.NONE
    assert plan.visual == Visual.NONE


def test_unknown_reason_routes_to_llamaparse():
    plan = plan_page(_page("some-new-reason"), figure_engine=PM)

    assert plan.text_engine == LP
    assert plan.visual == Visual.NONE


def test_policy_override_changes_one_route():
    policy = load_reason_policy(
        '{"vector-table": {"text_engine": "pymupdf", "visual": ["vector"]},'
        ' "embedded-images": {"visual": []}}'
    )

    table = plan_page(_page("vector-table"), figure_engine=LP, policy=policy)
    images = plan_page(_page("embedded-images"), figure_engine=LP, policy=policy)
    scanned = plan_page(_page("scanned"), figure_engine=LP, policy=policy)

    assert (table.text_engine, table.visual) == (PM, VECTOR)
    # Missing text_engine keeps the default (figure engine).
    assert (images.text_engine, images.visual) == (LP, Visual.NONE)
    # Untouched reasons keep their defaults.
    assert (scanned.text_engine, scanned.visual) == (LP, Visual.NONE)


def test_policy_override_can_add_a_reason():
    policy = load_reason_policy('{"handwriting": {"text_engine": "figure", "visual": ["raster"]}}')

    assert policy["handwriting"] == (PolicyEngine.FIGURE, RASTER)
    assert plan_page(_page("handwriting"), figure_engine=PM, policy=policy).text_engine == PM


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_blank_policy_is_the_default(blank):
    assert load_reason_policy(blank) == DEFAULT_REASON_POLICY


@pytest.mark.parametrize(
    "bad",
    [
        "{not json",
        "[1, 2]",
        '{"scanned": "llamaparse"}',
        '{"scanned": {"text_engine": "ocr"}}',
        '{"scanned": {"visual": "raster"}}',
        '{"scanned": {"visual": ["pixels"]}}',
    ],
)
def test_invalid_policy_is_rejected(bad):
    with pytest.raises(ValueError, match="PARSE_ROUTE_POLICY"):
        load_reason_policy(bad)


def test_parse_text_engine():
    assert parse_text_engine(" LlamaParse ") == LP
    assert parse_text_engine("pymupdf") == PM
    with pytest.raises(ValueError):
        parse_text_engine("gemini")
