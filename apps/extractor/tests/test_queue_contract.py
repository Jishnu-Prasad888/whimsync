"""The queue names and job options must match packages/core/src/queue."""

import re
from pathlib import Path

from src.config import Settings
from src.schemas.queue_jobs import (
    PIPELINE_JOB_OPTIONS,
)

CORE_QUEUE = Path(__file__).parents[3] / "packages/core/src/queue"
CONSTANTS_TS = (CORE_QUEUE / "constants.ts").read_text()


def test_job_options_match():
    block = re.search(r"PIPELINE_JOB_OPTIONS = (\{.*?\n\});", CONSTANTS_TS, re.DOTALL)
    assert block, "PIPELINE_JOB_OPTIONS not found in constants.ts"
    compact = re.sub(r"[\s\"']|,(?=\s*\})", "", block.group(1))
    expected = re.sub(r"[\s\"']", "", str(PIPELINE_JOB_OPTIONS))
    assert compact == expected


def test_queue_names_match():
    names = dict(re.findall(r'export const (\w+_QUEUE) = "([^"]+)"', CONSTANTS_TS))
    for setting in ("DOCUMENT_PARSING_QUEUE", "CHUNKING_QUEUE"):
        assert Settings.model_fields[setting].default == names[setting]
