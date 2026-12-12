import pytest

from src.config import Settings

RENAMED = [
    ("VLM_BATCH_MAX_IMAGES", "VLM_BATCH_MAX_CROPS", 3),
    ("PARSE_MAX_IMAGES", "PARSE_MAX_CROPS", 5),
    ("VLM_MEDIA_RESOLUTION_STANDARD", "VLM_MEDIA_RESOLUTION_RASTER", "low"),
    ("VLM_MEDIA_RESOLUTION_HIGH", "VLM_MEDIA_RESOLUTION_VECTOR", "ultra_high"),
]


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for new, old, _ in RENAMED:
        monkeypatch.delenv(new, raising=False)
        monkeypatch.delenv(old, raising=False)


@pytest.mark.parametrize(("new", "old", "value"), RENAMED)
def test_renamed_settings_accept_old_and_new_env_names(monkeypatch, new, old, value):
    monkeypatch.setenv(old, str(value))
    assert getattr(Settings(_env_file=None), new) == value

    monkeypatch.setenv(old, "1")
    monkeypatch.setenv(new, str(value))
    assert getattr(Settings(_env_file=None), new) == value
