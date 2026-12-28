from pathlib import Path

import pymupdf

from ..schemas.parsing import ParsedDocument, ParseOptions, ParseTier
from ..utils.errors import UnparseableDocumentError
from ..utils.logger import get_logger
from .layout_document import LayoutDocument
from .pdf_lane import pdf_call
from .strategies.balanced import BalancedParsingStrategy
from .strategies.base import BaseParsingStrategy
from .strategies.max import MaxParsingStrategy

logger = get_logger("parsing_engine")


def _open_pdf(pdf_path: Path, *, reuse_layout: bool = False) -> pymupdf.Document:
    """Opens a PDF, rejecting files that no retry could parse."""
    try:
        opener = LayoutDocument if reuse_layout else pymupdf.open
        doc = opener(str(pdf_path))
    except pymupdf.FileDataError as e:
        logger.warning(f"Cannot open {pdf_path.name}: {e}")
        raise UnparseableDocumentError("The document is corrupt and could not be opened.") from e

    if doc.needs_pass:
        doc.close()
        raise UnparseableDocumentError("The document is password-protected.")
    return doc


class ParsingEngine:
    """
    Central orchestration engine for PDF document layout parsing.
    Dispatches to Balanced or Max tier strategies based on configuration.
    """

    def __init__(self):
        self._strategies: dict[ParseTier, BaseParsingStrategy] = {
            ParseTier.BALANCED: BalancedParsingStrategy(),
            ParseTier.MAX: MaxParsingStrategy(),
        }

    async def parse(
        self,
        pdf_path: Path,
        work_dir: Path,
        tier: ParseTier | str = ParseTier.BALANCED,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        if not pdf_path.exists():
            raise FileNotFoundError(f"Target PDF does not exist: {pdf_path}")

        # Normalize tier
        if isinstance(tier, str):
            try:
                tier = ParseTier(tier.lower())
            except ValueError:
                logger.warning(f"Unknown tier '{tier}'. Defaulting to BALANCED.")
                tier = ParseTier.BALANCED

        strategy = self._strategies.get(tier, self._strategies[ParseTier.BALANCED])
        logger.info(f"Dispatching {pdf_path.name} to {tier.value.upper()} parsing strategy")

        doc = await pdf_call(_open_pdf, pdf_path, reuse_layout=tier == ParseTier.BALANCED)
        try:
            return await strategy.parse(doc, pdf_path, work_dir, options)
        finally:
            await pdf_call(doc.close)


parsing_engine = ParsingEngine()
