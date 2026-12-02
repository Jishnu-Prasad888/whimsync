import json
import re

import pytest

from src.config import settings
from src.parsing.crops import Crop
from src.services.vlm_service import (
    VLMService,
    batch_crops,
    estimate_image_tokens,
    media_resolution_for,
)


def _crop(n: int, w: int = 600, h: int = 400, kind: str = "raster") -> Crop:
    return Crop(
        id=f"p1_c{n}",
        page_number=0,
        kind=kind,
        bbox=(0, 0, 100, 100),
        image=b"\xff\xd8\xff" + bytes([n]),
        mime_type="image/jpeg",
        width_px=w,
        height_px=h,
        content_hash=str(n),
        caption=f"Figure {n}: test" if n == 1 else None,
    )


def _desc(crop_id: str) -> dict:
    return {
        "id": crop_id,
        "decorative": False,
        "kind": "chart",
        "description": f"Description of {crop_id}.",
        "text_in_image": "",
        "data": "",
    }


class FakeModels:
    """Answers with descriptions for the ids in the prompt, minus `drop`."""

    def __init__(self, drop: set[str] | None = None, invalid_first: bool = False):
        self.drop = drop or set()
        self.invalid_first = invalid_first
        self.requests: list[list[str]] = []

    def generate_content(self, model, contents, config=None):
        self.parts = [c for c in contents if not isinstance(c, str)]
        ids = [
            m.group(1)
            for c in contents
            if isinstance(c, str)
            for m in [re.search(r"id=(\S+)", c)]
            if m
        ]
        self.requests.append(ids)
        assert config.response_mime_type == "application/json"
        if self.invalid_first and len(self.requests) == 1:
            text = "not json"
        else:
            keep = [i for i in ids if not (len(ids) > 1 and i in self.drop)]
            text = json.dumps([_desc(i) for i in keep])
        return type("Resp", (), {"text": text})()


def _service(models: FakeModels, monkeypatch) -> VLMService:
    svc = VLMService(api_key="k", delay_seconds=0, max_retries=0)
    monkeypatch.setattr(svc, "_get_client", lambda: type("C", (), {"models": models})())
    return svc


@pytest.fixture(autouse=True)
def _resolutions(monkeypatch):
    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_RASTER", "medium")
    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_VECTOR", "high")


def test_media_resolution_and_tokens_follow_crop_kind(monkeypatch):
    photo, chart = _crop(1), _crop(2, kind="vector")

    assert (media_resolution_for(photo), estimate_image_tokens(photo)) == ("medium", 560)
    assert (media_resolution_for(chart), estimate_image_tokens(chart)) == ("high", 1120)
    # Size doesn't matter on Gemini 3, only the level.
    assert estimate_image_tokens(_crop(3, 4000, 4000)) == 560

    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_RASTER", "huge")
    with pytest.raises(ValueError, match="media resolution"):
        media_resolution_for(photo)


def test_batch_crops_respects_count_and_token_budget():
    crops = [_crop(n) for n in range(1, 11)]  # 560 tokens each

    by_count = batch_crops(crops, max_crops=4, token_budget=100_000)
    by_tokens = batch_crops(crops, max_crops=8, token_budget=560 * 3)

    assert [len(b) for b in by_count] == [4, 4, 2]
    assert [len(b) for b in by_tokens] == [3, 3, 3, 1]
    # An image over the budget on its own still gets a batch.
    chart = _crop(11, kind="vector")
    assert batch_crops([chart, crops[1]], 8, 560) == [[chart], [crops[1]]]


async def test_each_image_part_carries_its_media_resolution(monkeypatch):
    models = FakeModels()
    svc = _service(models, monkeypatch)

    await svc.describe_figures([_crop(1), _crop(2, kind="vector")])

    levels = [p.media_resolution.level.value for p in models.parts]
    assert levels == ["MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH"]


async def test_describe_figures_batches_and_keys_by_id(monkeypatch):
    models = FakeModels()
    svc = _service(models, monkeypatch)
    crops = [_crop(n) for n in range(1, 4)]

    result = await svc.describe_figures(crops)

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert result["p1_c2"].description == "Description of p1_c2."
    assert models.requests == [["p1_c1", "p1_c2", "p1_c3"]]


async def test_missing_ids_are_retried_one_by_one(monkeypatch):
    models = FakeModels(drop={"p1_c2"})
    svc = _service(models, monkeypatch)

    result = await svc.describe_figures([_crop(n) for n in range(1, 4)])

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert models.requests[1:] == [["p1_c2"]]


async def test_invalid_json_falls_back_to_single_requests(monkeypatch):
    models = FakeModels(invalid_first=True)
    svc = _service(models, monkeypatch)

    result = await svc.describe_figures([_crop(1), _crop(2)])

    assert set(result) == {"p1_c1", "p1_c2"}
    assert sorted(models.requests[1:]) == [["p1_c1"], ["p1_c2"]]


async def test_describe_figures_without_key_returns_nothing():
    svc = VLMService(api_key="k", delay_seconds=0)
    svc.api_key = None  # constructor falls back to the env key for a falsy value

    assert await svc.describe_figures([_crop(1)]) == {}


class FakeBatches:
    """Gemini Batch API: jobs finish after `polls_needed` gets; batch indexes in `fail` error."""

    def __init__(self, polls_needed: int = 1, fail: set[int] | None = None, create_error=None):
        self.polls_needed = polls_needed
        self.fail = fail or set()
        self.create_error = create_error
        self.created: list[list] = []
        self.cancelled: list[str] = []
        self.gets = 0

    def _job(self, state: str):
        responses = []
        if state == "JOB_STATE_SUCCEEDED":
            for req in self.created[-1]:
                idx = int(req.metadata["batch"])
                ids = [
                    m.group(1)
                    for c in req.contents
                    if isinstance(c, str)
                    for m in [re.search(r"id=(\S+)", c)]
                    if m
                ]
                if idx in self.fail:
                    responses.append(
                        type(
                            "R", (), {"metadata": req.metadata, "error": "boom", "response": None}
                        )()
                    )
                else:
                    resp = type("Resp", (), {"text": json.dumps([_desc(i) for i in ids])})()
                    responses.append(
                        type("R", (), {"metadata": req.metadata, "error": None, "response": resp})()
                    )
        state_obj = type("S", (), {"name": state})()
        return type(
            "Job",
            (),
            {
                "name": "batches/1",
                "state": state_obj,
                "error": None,
                "dest": type("D", (), {"inlined_responses": responses})(),
            },
        )()

    def create(self, model, src, config=None):
        if self.create_error:
            raise self.create_error
        self.created.append(src)
        return self._job("JOB_STATE_PENDING")

    def get(self, name):
        self.gets += 1
        return self._job(
            "JOB_STATE_SUCCEEDED" if self.gets >= self.polls_needed else "JOB_STATE_RUNNING"
        )

    def cancel(self, name):
        self.cancelled.append(name)


def _batch_service(monkeypatch, batches: FakeBatches, models: FakeModels | None = None):
    models = models or FakeModels()
    svc = VLMService(api_key="k", delay_seconds=0, max_retries=0)
    client = type("C", (), {"models": models, "batches": batches})()
    monkeypatch.setattr(svc, "_get_client", lambda: client)
    monkeypatch.setattr(settings, "VLM_FIGURE_BATCH_API", True)
    monkeypatch.setattr(settings, "VLM_FIGURE_BATCH_POLL_SECONDS", 0)
    monkeypatch.setattr(settings, "VLM_FIGURE_BATCH_WAIT_SECONDS", 5)
    monkeypatch.setattr(settings, "VLM_BATCH_MAX_CROPS", 2)
    return svc, models


async def test_batch_api_mode_describes_without_interactive_calls(monkeypatch):
    batches = FakeBatches(polls_needed=2)
    svc, models = _batch_service(monkeypatch, batches)

    result = await svc.describe_figures([_crop(n) for n in range(1, 4)])

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert len(batches.created) == 1 and len(batches.created[0]) == 2  # 2 requests in one job
    assert models.requests == []


async def test_batch_api_partial_failure_falls_back_for_that_batch(monkeypatch):
    batches = FakeBatches(fail={1})
    svc, models = _batch_service(monkeypatch, batches)

    result = await svc.describe_figures([_crop(n) for n in range(1, 4)])

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert models.requests == [["p1_c3"]]  # only the failed request went interactive


async def test_batch_api_deadline_cancels_and_goes_interactive(monkeypatch):
    batches = FakeBatches(polls_needed=10**6)
    svc, models = _batch_service(monkeypatch, batches)
    monkeypatch.setattr(settings, "VLM_FIGURE_BATCH_WAIT_SECONDS", 0)

    result = await svc.describe_figures([_crop(1), _crop(2)])

    assert set(result) == {"p1_c1", "p1_c2"}
    assert batches.cancelled == ["batches/1"]
    assert models.requests == [["p1_c1", "p1_c2"]]


async def test_batch_api_creation_error_goes_interactive(monkeypatch):
    batches = FakeBatches(create_error=RuntimeError("400 batch not supported for model"))
    svc, models = _batch_service(monkeypatch, batches)

    result = await svc.describe_figures([_crop(1)])

    assert set(result) == {"p1_c1"}
    assert models.requests == [["p1_c1"]]
