import json

import httpx
import pytest

from src.services import llamaparse_service as lp_module
from src.services.llamaparse_service import LlamaParseService, scope_allowed, target_pages


@pytest.fixture(autouse=True)
def _no_backoff(monkeypatch):
    monkeypatch.setattr(lp_module, "_backoff", lambda *_: 0.0)


@pytest.fixture
def pdf(tmp_path):
    path = tmp_path / "doc.pdf"
    path.write_bytes(b"%PDF-1.7 test")
    return path


class FakeLlamaParse:
    """In-memory LlamaParse v2 API: jobs complete after one RUNNING poll."""

    def __init__(self, fail_pages: frozenset[int] = frozenset(), upload_status: int = 200):
        self.fail_pages = fail_pages  # 1-based pages whose jobs always FAIL
        self.upload_status = upload_status
        self.jobs: dict[str, list[int]] = {}
        self.polls: dict[str, int] = {}
        self.created: list[str] = []
        self.rate_limited_once = False
        self.auth: set[str] = set()

    @staticmethod
    def _pages(spec: str) -> list[int]:
        out: list[int] = []
        for part in spec.split(","):
            if "-" in part:
                a, b = part.split("-")
                out.extend(range(int(a), int(b) + 1))
            else:
                out.append(int(part))
        return out

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.auth.add(request.headers.get("authorization", ""))
        path = request.url.path
        if path == "/api/v1/beta/files":
            if self.upload_status != 200:
                return httpx.Response(self.upload_status, text="nope")
            return httpx.Response(200, json={"id": "file-1"})
        if path == "/api/v2/parse" and request.method == "POST":
            if not self.rate_limited_once:
                self.rate_limited_once = True
                return httpx.Response(429, headers={"retry-after": "0"})
            body = json.loads(request.content)
            assert body["file_id"] == "file-1"
            assert body["tier"] == "cost_effective"
            spec = body["page_ranges"]["target_pages"]
            job_id = f"job-{len(self.jobs) + 1}"
            self.jobs[job_id] = self._pages(spec)
            self.created.append(spec)
            return httpx.Response(200, json={"id": job_id, "status": "PENDING"})
        if path.startswith("/api/v2/parse/"):
            job_id = path.rsplit("/", 1)[1]
            pages = self.jobs[job_id]
            failed = any(p in self.fail_pages for p in pages)
            if request.url.params.get("expand") == "markdown":
                return httpx.Response(
                    200,
                    json={
                        "job": {"id": job_id, "status": "COMPLETED"},
                        "markdown": {
                            "pages": [
                                {"page_number": p, "success": True, "markdown": f"# LP page {p}"}
                                for p in pages
                            ]
                        },
                    },
                )
            self.polls[job_id] = self.polls.get(job_id, 0) + 1
            status = "RUNNING" if self.polls[job_id] == 1 else ("FAILED" if failed else "COMPLETED")
            return httpx.Response(
                200, json={"job": {"id": job_id, "status": status, "error_message": None}}
            )
        return httpx.Response(404)


def _service(api: FakeLlamaParse, **kwargs) -> LlamaParseService:
    return LlamaParseService(
        api_key="test-key",
        base_url="https://lp.test",
        tier="cost_effective",
        chunk_pages=kwargs.pop("chunk_pages", 2),
        poll_seconds=0,
        transport=httpx.MockTransport(api),
        **kwargs,
    )


@pytest.mark.parametrize(
    ("pages", "expected"),
    [([], ""), ([0], "1"), ([0, 2, 3, 4], "1,3-5"), ([9, 1, 2, 2], "2-3,10")],
)
def test_target_pages(pages, expected):
    assert target_pages(pages) == expected


def test_scope_allowed():
    disabled = "acme, globex/secret"
    assert scope_allowed("acme", "default", disabled) is False
    assert scope_allowed("globex", "secret", disabled) is False
    assert scope_allowed("globex", "default", disabled) is True
    assert scope_allowed("initech", None, disabled) is True
    assert scope_allowed(None, None, disabled) is True


async def test_parses_routed_pages_in_chunks(pdf):
    api = FakeLlamaParse()

    result = await _service(api).parse_pages(pdf, [4, 0, 2])

    assert result.pages == {0: "# LP page 1", 2: "# LP page 3", 4: "# LP page 5"}
    assert result.failed == []
    assert sorted(api.created) == ["1,3", "5"]  # 2 pages per chunk, non-contiguous
    assert api.auth == {"Bearer test-key"}
    assert api.rate_limited_once  # the 429 was retried


async def test_failing_chunk_is_retried_page_by_page(pdf):
    api = FakeLlamaParse(fail_pages=frozenset({2}))

    result = await _service(api, chunk_pages=3).parse_pages(pdf, [0, 1, 2])

    assert result.pages == {0: "# LP page 1", 2: "# LP page 3"}
    assert result.failed == [1]
    # Two attempts at the chunk, then one job per page.
    assert api.created[:2] == ["1-3", "1-3"]
    assert sorted(api.created[2:]) == ["1", "2", "3"]
    assert result.jobs == 5


async def test_upload_failure_marks_every_page_failed(pdf):
    api = FakeLlamaParse(upload_status=401)

    result = await _service(api).parse_pages(pdf, [0, 1])

    assert result.pages == {}
    assert result.failed == [0, 1]


async def test_without_api_key_nothing_is_sent(pdf):
    api = FakeLlamaParse()
    service = LlamaParseService(api_key="", transport=httpx.MockTransport(api))

    result = await service.parse_pages(pdf, [0, 3])

    assert service.is_available() is False
    assert result.failed == [0, 3]
    assert api.auth == set()


async def test_no_pages_means_no_calls(pdf):
    api = FakeLlamaParse()

    result = await _service(api).parse_pages(pdf, [])

    assert result.pages == {} and result.failed == [] and api.auth == set()


def _malformed_api(**overrides) -> httpx.MockTransport:
    """API whose replies are valid except for the overridden ones."""
    replies = {
        "upload": {"id": "file-1"},
        "create": {"id": "job-1"},
        "status": {"job": {"status": "COMPLETED"}},
        "result": {"markdown": {"pages": [{"page_number": 1, "markdown": "# One"}]}},
    } | overrides

    def reply(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/files"):
            kind = "upload"
        elif request.method == "POST":
            kind = "create"
        else:
            kind = "result" if "expand" in request.url.params else "status"
        return httpx.Response(200, json=replies[kind])

    return httpx.MockTransport(reply)


@pytest.mark.parametrize(
    "overrides",
    [
        {"upload": {"id": {"nested": 1}}},
        {"create": {"job": "job-1"}},
        {"status": {"job": "COMPLETED"}},
        {"result": {"markdown": "# One"}},
        {"result": {"markdown": {"pages": "# One"}}},
        {"result": {"markdown": {"pages": ["# One"]}}},
        {"result": {"markdown": {"pages": [{"page_number": 1, "markdown": {"a": 1}}]}}},
    ],
    ids=str,
)
async def test_malformed_replies_mark_the_page_failed(overrides, pdf):
    service = LlamaParseService(
        api_key="k", max_retries=0, poll_seconds=0, transport=_malformed_api(**overrides)
    )

    result = await service.parse_pages(pdf, [0])

    assert result.pages == {}
    assert result.failed == [0]


async def test_a_malformed_page_does_not_discard_the_others(pdf):
    pages = [{"page_number": 1, "markdown": "# One"}, {"page_number": 2, "markdown": 5}]
    service = LlamaParseService(
        api_key="k",
        max_retries=0,
        poll_seconds=0,
        transport=_malformed_api(result={"markdown": {"pages": pages}}),
    )

    result = await service.parse_pages(pdf, [0, 1])

    assert result.pages == {0: "# One"}
    assert result.failed == [1]
