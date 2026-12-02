import json
import re
from types import SimpleNamespace

from src.config import settings
from src.parsing.engine import ParsingEngine
from src.parsing.evaluation_trace import TraceRecorder
from src.services.llamaparse_service import LlamaParseResult, LlamaParseService, llamaparse_service
from src.services.vlm_service import VLMService, vlm_service
from tests.test_balanced_v2_strategy import _make_pdf


class FigureModels:
    def generate_content(self, model, contents, config=None):
        ids = [
            m.group(1)
            for c in contents
            if isinstance(c, str)
            for m in [re.search(r"id=(\S+)", c)]
            if m
        ]
        text = json.dumps(
            [
                {"id": i, "decorative": False, "kind": "photo", "description": f"Photo {i}."}
                for i in ids
            ]
        )
        usage = SimpleNamespace(prompt_token_count=600, candidates_token_count=40)
        return SimpleNamespace(text=text, usage_metadata=usage, candidates=[])


async def test_trace_records_llamaparse_routes_and_figure_batches(tmp_path, monkeypatch):
    pdf = tmp_path / "mixed.pdf"
    _make_pdf(pdf)

    async def parse_pages(self, pdf_path, pages):
        return LlamaParseResult(pages={i: f"# LP page {i + 1}" for i in pages}, jobs=1)

    client = SimpleNamespace(models=FigureModels())
    monkeypatch.setattr(settings, "PARSE_ROUTER_V2", True)
    monkeypatch.setattr(settings, "PARSE_FIGURE_TEXT_ENGINE", "llamaparse")
    monkeypatch.setattr(LlamaParseService, "is_available", lambda self: True)
    monkeypatch.setattr(LlamaParseService, "parse_pages", parse_pages)
    monkeypatch.setattr(VLMService, "is_available", lambda self: True)
    # On the instance: other tests' monkeypatch undo can leave an instance-level
    # _get_client behind, which would shadow a class-level patch.
    monkeypatch.setattr(vlm_service, "_get_client", lambda: client)
    monkeypatch.setattr(vlm_service, "delay_seconds", 0)

    with TraceRecorder() as recorder:
        parsed = await ParsingEngine().parse(pdf, tmp_path, "balanced")

    assert parsed.metadata["strategy"] == "router_v2"
    assert [recorder.route(i) for i in range(4)] == ["native", "llamaparse", "llamaparse", "empty"]

    (figure_call,) = [c for c in recorder.vlm_calls if c["kind"] == "figures"]
    assert figure_call["crop_ids"] == ["p3_c1"]
    assert figure_call["pages"] == [3]
    assert figure_call["ok"] and figure_call["figures"] == 1
    assert (figure_call["input_tokens"], figure_call["output_tokens"]) == (600, 40)

    pages = recorder.pages(4)
    assert [p["parser"] for p in pages] == ["pymupdf4llm", "llamaparse", "llamaparse", None]
    assert [p["figures_sent"] for p in pages] == [0, 0, 1, 0]

    # Everything patched on the shared instances is removed again.
    assert "_describe_batch" not in vlm_service.__dict__
    assert "parse_pages" not in llamaparse_service.__dict__
