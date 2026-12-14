from typing import Any, Literal

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

# Retry and retention settings of every pipeline job. Mirrors PIPELINE_JOB_OPTIONS in
# packages/core/src/queue/constants.ts; tests/test_queue_contract.py compares them.
PIPELINE_JOB_OPTIONS: dict[str, Any] = {
    "attempts": 3,
    "backoff": {"type": "exponential", "delay": 2000},
    "removeOnComplete": {"age": 86400, "count": 1000},
    "removeOnFail": {"age": 604800},
}


class BaseQueueJob(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        serialize_by_alias=True,
    )


class IngestionJobScope(BaseQueueJob):
    """Database UUIDs scoping every pipeline job (mirrors packages/core IngestionJobScope)."""

    org_id: str
    workspace_id: str
    source_id: str
    ingestion_id: str

    @property
    def storage_prefix(self) -> str:
        """Object storage prefix for this ingestion's artifacts."""
        return f"uploads/{self.org_id}/{self.workspace_id}/{self.ingestion_id}"


class DocumentParsingJobData(IngestionJobScope):
    storage_key: str
    file_name: str
    file_extension: str
    tier: Literal["balanced", "max"] | None = "balanced"


class ChunkingJobData(IngestionJobScope):
    source_type: Literal["text_file", "inline_text"] = "text_file"
    storage_key: str | None = None
    pdf_storage_key: str | None = None
    raw_text_inline: str | None = None
    file_name: str | None = None
    file_extension: str | None = ".md"
