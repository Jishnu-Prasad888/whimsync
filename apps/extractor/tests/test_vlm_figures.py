import json
import re

import pytest

from src.config import settings
from src.schemas.parsing import FigureImage
from src.services.vlm_service import (
    VLMService,
    batch_crops,
    estimate_image_tokens,
    media_resolution_for,
)


def _crop(n: int, w: int = 600, h: int = 400, kind: str = "raster") -> FigureImage:
    return FigureImage(
        id=f"p1_c{n}",
        page_number=0,
        kind=kind,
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


async def test_describe_figures_forwards_explicit_model(monkeypatch):
    seen_models: list[str] = []

    class TrackingModels(FakeModels):
        def generate_content(self, model, contents, config=None):
            seen_models.append(model)
            return super().generate_content(model, contents, config)

    models = TrackingModels()
    svc = _service(models, monkeypatch)

    await svc.describe_figures([_crop(1)], model="gemini-3.1-flash-lite")

    assert seen_models == ["gemini-3.1-flash-lite"]
