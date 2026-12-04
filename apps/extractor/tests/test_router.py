import pytest

from src.parsing.router import (
    DEFAULT_REASON_POLICY,
    TextEngine,
    load_reason_policy,
    parse_text_engine,
    plan_page,
)
from src.schemas.parsing import PageComplexity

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
    ("reasons", "engine"),
    [
        ((), PM),
        (("vector-table",), PM),
        (("embedded-images",), PM),
        (("sparse-raster",), PM),
        (("vector-table", "embedded-images"), PM),
        (("dense-vector-table",), LP),
        (("vector-graphic",), LP),
        (("vector-table", "vector-graphic"), LP),
        (("scanned",), LP),
        (("garbled", "embedded-images"), LP),
        (("sparse-vector",), LP),
        (("sparse-raster", "vector-graphic"), LP),
        (("no-text", "embedded-images"), LP),
        (("empty",), TextEngine.NONE),
    ],
)
def test_plan_page_worked_examples(reasons, engine):
    plan = plan_page(_page(*reasons))

    assert plan.page_number == 4
    assert plan.reasons == list(reasons)
    assert plan.text_engine == engine


def test_empty_page_ignores_other_reasons():
    page = PageComplexity(page_number=0, needs_ocr=False, reasons=[], is_empty=True)

    plan = plan_page(page)

    assert plan.text_engine == TextEngine.NONE


def test_unknown_reason_routes_to_llamaparse():
    plan = plan_page(_page("some-new-reason"))

    assert plan.text_engine == LP


def test_policy_override_accepts_object_or_string():
    policy = load_reason_policy(
        '{"vector-table": {"text_engine": "llamaparse"}, "vector-graphic": "pymupdf"}'
    )

    assert plan_page(_page("vector-table"), policy=policy).text_engine == LP
    assert plan_page(_page("vector-graphic"), policy=policy).text_engine == PM
    assert plan_page(_page("scanned"), policy=policy).text_engine == LP


def test_policy_override_can_add_a_reason():
    policy = load_reason_policy('{"handwriting": "llamaparse"}')

    assert policy["handwriting"] == LP
    assert plan_page(_page("handwriting"), policy=policy).text_engine == LP


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_blank_policy_is_the_default(blank):
    assert load_reason_policy(blank) == DEFAULT_REASON_POLICY


@pytest.mark.parametrize(
    "bad",
    [
        "{not json",
        "[1, 2]",
        '{"scanned": 123}',
        '{"scanned": "ocr"}',
        '{"scanned": {"text_engine": "ocr"}}',
    ],
)
def test_invalid_policy_is_rejected(bad):
    with pytest.raises(ValueError, match="PARSE_ROUTE_POLICY"):
        load_reason_policy(bad)


def test_parse_text_engine():
    assert parse_text_engine(" LlamaParse ") == LP
    assert parse_text_engine("pymupdf") == PM
    assert parse_text_engine("none") == TextEngine.NONE
    with pytest.raises(ValueError):
        parse_text_engine("gemini")
