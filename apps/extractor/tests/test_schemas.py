from src.schemas.parsing import PageComplexity, ParseTier
from src.schemas.queue_jobs import ChunkingJobData, DocumentParsingJobData


def test_document_parsing_job_data_camel_case_deserialization():
    raw_payload = {
        "orgId": "org_123",
        "workspaceId": "ws_456",
        "sourceId": "src_789",
        "ingestionId": "11111111-1111-1111-1111-111111111111",
        "storageKey": "uploads/org_123/ws_456/1111/raw.pdf",
        "fileName": "report.pdf",
        "fileExtension": ".pdf",
        "tier": "balanced",
    }

    job_data = DocumentParsingJobData.model_validate(raw_payload)

    assert job_data.org_id == "org_123"
    assert job_data.workspace_id == "ws_456"
    assert job_data.source_id == "src_789"
    assert job_data.ingestion_id == "11111111-1111-1111-1111-111111111111"
    assert job_data.storage_key == "uploads/org_123/ws_456/1111/raw.pdf"
    assert job_data.file_name == "report.pdf"
    assert job_data.file_extension == ".pdf"
    assert job_data.tier == "balanced"
    assert job_data.storage_prefix == (
        "uploads/org_123/ws_456/11111111-1111-1111-1111-111111111111"
    )


def test_chunking_job_data_camel_case_serialization():
    chunking_job = ChunkingJobData(
        org_id="org_123",
        workspace_id="ws_456",
        source_id="src_789",
        ingestion_id="22222222-2222-2222-2222-222222222222",
        source_type="text_file",
        storage_key="uploads/org_123/ws_456/2222/document.md",
        pdf_storage_key="uploads/org_123/ws_456/2222/converted.pdf",
        file_name="document.md",
        file_extension=".md",
    )

    serialized = chunking_job.model_dump(by_alias=True, exclude_none=True)

    assert serialized == {
        "orgId": "org_123",
        "workspaceId": "ws_456",
        "sourceId": "src_789",
        "ingestionId": "22222222-2222-2222-2222-222222222222",
        "sourceType": "text_file",
        "storageKey": "uploads/org_123/ws_456/2222/document.md",
        "pdfStorageKey": "uploads/org_123/ws_456/2222/converted.pdf",
        "fileName": "document.md",
        "fileExtension": ".md",
    }


def test_parse_tier_enum():
    assert ParseTier.BALANCED == "balanced"
    assert ParseTier.MAX == "max"
    assert ParseTier("balanced") == ParseTier.BALANCED
    assert ParseTier("max") == ParseTier.MAX


def test_page_complexity_model():
    complexity = PageComplexity(
        page_number=0,
        needs_ocr=True,
        reasons=["scanned"],
        is_garbled=False,
        full_page_image=True,
        text_coverage=0.01,
        image_coverage=0.95,
        vg_coverage=0.0,
        text_length=15,
    )

    assert complexity.needs_ocr is True
    assert "scanned" in complexity.reasons
    assert complexity.full_page_image is True
