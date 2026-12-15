import os
import shutil
import stat
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pymupdf
import pytest

from src.services.office_converter import OfficeConverterService
from src.utils.errors import UnparseableDocumentError

needs_libreoffice = pytest.mark.skipif(
    shutil.which("soffice") is None, reason="LibreOffice is not installed"
)

_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_OOXML = "http://schemas.openxmlformats.org"


def _docx(path: Path, text: str) -> Path:
    """Smallest document LibreOffice opens as .docx."""
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{_OOXML}/package/2006/content-types">'
            '<Default Extension="rels" '
            'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.'
            'openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        )
        z.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{_OOXML}/package/2006/relationships"><Relationship Id="r1" '
            f'Type="{_OOXML}/officeDocument/2006/relationships/officeDocument" '
            'Target="word/document.xml"/></Relationships>',
        )
        z.writestr(
            "word/document.xml",
            f'<w:document xmlns:w="{_W}"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p>'
            "</w:body></w:document>",
        )
    return path


def _fake_soffice(tmp_path: Path, script: str) -> OfficeConverterService:
    executable = tmp_path / "soffice"
    executable.write_text(f"#!/bin/sh\n{script}\n")
    executable.chmod(executable.stat().st_mode | stat.S_IXUSR)
    return OfficeConverterService(executable_path=str(executable))


def _is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A killed process stays visible as a zombie until its new parent reaps it
    status = Path(f"/proc/{pid}/stat")
    return not status.exists() or status.read_text().rpartition(")")[2].split()[0] != "Z"


def test_missing_executable_raises_error():
    converter = OfficeConverterService(executable_path="soffice_non_existent")
    with pytest.raises(RuntimeError) as exc_info:
        converter.convert_to_pdf(Path("missing_file.docx"), Path("out_dir"))

    assert "soffice" in str(exc_info.value).lower()


def test_timeout_kills_the_whole_process_tree(tmp_path):
    pid_file = tmp_path / "child.pid"
    converter = _fake_soffice(tmp_path, f"sleep 60 &\necho $! > {pid_file}\nwait")
    source = _docx(tmp_path / "raw.docx", "x")

    with pytest.raises(TimeoutError):
        converter.convert_to_pdf(source, tmp_path / "out", timeout_seconds=0.5)

    child = int(pid_file.read_text())
    deadline = time.monotonic() + 2
    while _is_running(child) and time.monotonic() < deadline:
        time.sleep(0.02)
    assert not _is_running(child)


def test_crash_is_retryable_and_hides_server_paths(tmp_path):
    converter = _fake_soffice(tmp_path, "echo 'failed at /srv/secret' >&2\nexit 81")
    source = _docx(tmp_path / "raw.docx", "x")

    with pytest.raises(RuntimeError) as exc_info:
        converter.convert_to_pdf(source, tmp_path / "out")

    assert not isinstance(exc_info.value, UnparseableDocumentError)
    assert "81" in str(exc_info.value)
    assert "/srv" not in str(exc_info.value)


def test_clean_exit_without_output_is_permanent(tmp_path):
    converter = _fake_soffice(tmp_path, "exit 0")
    source = _docx(tmp_path / "raw.docx", "x")

    with pytest.raises(UnparseableDocumentError) as exc_info:
        converter.convert_to_pdf(source, tmp_path / "out")

    assert str(tmp_path) not in str(exc_info.value)


@needs_libreoffice
def test_parallel_conversions_succeed(tmp_path, monkeypatch):
    # Keeps a LibreOffice the developer has open from serving the conversions
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    converter = OfficeConverterService()

    def convert(i: int) -> str:
        source = _docx(tmp_path / f"doc{i}.docx", f"Document number {i}")
        pdf = converter.convert_to_pdf(source, tmp_path / f"out{i}")
        with pymupdf.open(str(pdf)) as doc:
            return doc[0].get_text().strip()

    with ThreadPoolExecutor(max_workers=3) as pool:
        texts = list(pool.map(convert, range(3)))

    assert texts == [f"Document number {i}" for i in range(3)]


@needs_libreoffice
def test_corrupt_document_is_permanent(tmp_path):
    source = tmp_path / "raw.docx"
    source.write_bytes(b"PK\x03\x04 not a real archive")

    with pytest.raises(UnparseableDocumentError):
        OfficeConverterService().convert_to_pdf(source, tmp_path / "out")
