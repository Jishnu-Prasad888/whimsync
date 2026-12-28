"""All parser jobs in a worker share one PyMuPDF owner. Network I/O stays async."""

import asyncio
import contextvars
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from typing import TypeVar

import pymupdf

_T = TypeVar("_T")
_owner = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pdf-owner")


async def pdf_call(fn: Callable[..., _T], *args, **kwargs) -> _T:
    context = contextvars.copy_context()
    future = asyncio.get_running_loop().run_in_executor(
        _owner, context.run, partial(fn, *args, **kwargs)
    )
    # A cancelled job must not delete its workspace while MuPDF is still writing.
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        await asyncio.gather(future, return_exceptions=True)
        raise


def render_scan(doc: pymupdf.Document, index: int, target: Path) -> None:
    doc[index].get_pixmap(matrix=pymupdf.Matrix(2.5, 2.5)).save(str(target))


def page_links(doc: pymupdf.Document, index: int, markdown: str) -> str:
    from .link_injector import inject_links_inline

    return inject_links_inline(doc[index], markdown)
