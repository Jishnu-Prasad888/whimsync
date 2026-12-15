import os
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path

from ..config import settings
from ..utils.errors import UnparseableDocumentError
from ..utils.logger import get_logger

logger = get_logger("office_converter")


def _kill_process_tree(process: subprocess.Popen) -> None:
    """`soffice` is a wrapper: killing it alone would leave `soffice.bin` running."""
    if hasattr(os, "killpg"):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        process.kill()
    process.communicate()


class OfficeConverterService:
    def __init__(self, executable_path: str | None = None):
        self.executable = self._resolve_executable(executable_path or settings.LIBREOFFICE_PATH)

    def _resolve_executable(self, requested: str) -> str | None:
        # Search PATH directly via shutil.which (cross-platform: works on Linux, macOS, Windows, Docker)
        found = shutil.which(requested)
        if found:
            return found

        # If user supplied a direct absolute/relative file path to the binary
        candidate = Path(requested)
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)

        return None

    def is_available(self) -> bool:
        return self.executable is not None

    def convert_to_pdf(self, input_file: Path, out_dir: Path, timeout_seconds: float = 90) -> Path:
        """
        Converts an Office document (.docx, .pptx, .xlsx) to PDF using headless LibreOffice.
        Returns the Path to the converted PDF.

        Blocks until LibreOffice exits: call it from a worker thread. Every conversion
        gets its own LibreOffice profile, because instances sharing one fail or hand
        their file over to the instance that is already running.
        """
        if not self.executable:
            raise RuntimeError(
                "LibreOffice executable ('soffice') not found. "
                "Please install LibreOffice and ensure 'soffice' is in PATH or set LIBREOFFICE_PATH."
            )

        if not input_file.exists():
            raise FileNotFoundError(f"Input office file not found: {input_file}")

        out_dir.mkdir(parents=True, exist_ok=True)

        logger.info(f"Converting office doc to PDF: {input_file.name}")
        with tempfile.TemporaryDirectory(
            prefix="whimsync_soffice_", ignore_cleanup_errors=True
        ) as profile_dir:
            self._run_soffice(input_file, out_dir, Path(profile_dir), timeout_seconds)

        expected_pdf_name = f"{input_file.stem}.pdf"
        output_pdf = out_dir / expected_pdf_name

        if not output_pdf.exists():
            # Sometimes LibreOffice sanitizes the output filename; find any newly created pdf
            generated_pdfs = list(out_dir.glob("*.pdf"))
            if generated_pdfs:
                output_pdf = generated_pdfs[0]
            else:
                # LibreOffice reports an unreadable input by exiting cleanly without output
                raise UnparseableDocumentError(
                    "The document could not be converted to PDF. "
                    "It may be corrupt or password-protected."
                )

        logger.info(
            f"Successfully converted {input_file.name} -> {output_pdf.name} ({output_pdf.stat().st_size} bytes)"
        )
        return output_pdf

    def _run_soffice(
        self, input_file: Path, out_dir: Path, profile_dir: Path, timeout_seconds: float
    ) -> None:
        process = subprocess.Popen(
            [
                self.executable,
                f"-env:UserInstallation={profile_dir.as_uri()}",
                "--headless",
                "--convert-to",
                "pdf",
                "--outdir",
                str(out_dir),
                str(input_file),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,  # own process group, see _kill_process_tree
        )
        try:
            _, stderr = process.communicate(timeout=timeout_seconds)
        except subprocess.TimeoutExpired:
            _kill_process_tree(process)
            raise TimeoutError(f"Office conversion timed out after {timeout_seconds}s") from None

        if process.returncode != 0:
            logger.error(
                f"LibreOffice conversion failed (exit code {process.returncode}): {stderr}"
            )
            raise RuntimeError(f"Office conversion failed (exit code {process.returncode})")


office_converter = OfficeConverterService()
