import json
from typing import Any

import asyncpg

from ..config import settings
from ..utils.logger import get_logger

logger = get_logger("db_service")


def _matched_row(command_tag: str) -> bool:
    """Whether an UPDATE changed a row, from its command tag ("UPDATE <count>")."""
    return command_tag.rpartition(" ")[2] != "0"


class DatabaseService:
    def __init__(self):
        self._pool: asyncpg.Pool | None = None

    async def get_pool(self) -> asyncpg.Pool:
        if self._pool is None:
            self._pool = await asyncpg.create_pool(
                dsn=settings.DATABASE_URL,
                min_size=1,
                max_size=5,
            )
        return self._pool

    async def close(self):
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    async def mark_parsing(self, ingestion_id: str) -> bool:
        """
        Moves an ingestion to 'parsing', clearing an earlier attempt's failure.
        Returns False when the ingestion no longer exists.
        """
        pool = await self.get_pool()
        async with pool.acquire() as conn:
            result = await conn.execute(
                """
                UPDATE ingestions
                SET status = 'parsing'::ingestion_status,
                    error_message = NULL,
                    completed_at = NULL,
                    updated_at = NOW()
                WHERE id = $1::uuid
                """,
                ingestion_id,
            )
        if not _matched_row(result):
            return False
        logger.info(f"Updated ingestion {ingestion_id} status -> parsing")
        return True

    async def mark_failed(self, ingestion_id: str, error_message: str) -> None:
        """Marks an ingestion failed, recording the reason and completion time."""
        pool = await self.get_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                UPDATE ingestions
                SET status = 'failed'::ingestion_status,
                    error_message = $1,
                    completed_at = NOW(),
                    updated_at = NOW()
                WHERE id = $2::uuid
                """,
                error_message,
                ingestion_id,
            )
        logger.info(f"Marked ingestion {ingestion_id} failed: {error_message}")

    async def update_parsing_complete(
        self,
        ingestion_id: str,
        markdown_storage_key: str,
        converted_pdf_storage_key: str | None = None,
    ) -> bool:
        """
        Stores the Markdown and converted PDF keys of an ingestion upon Stage 2 completion.
        Returns False when the ingestion no longer exists.
        """
        pool = await self.get_pool()
        async with pool.acquire() as conn:
            result = await conn.execute(
                """
                UPDATE ingestions
                SET markdown_storage_key = $1,
                    converted_pdf_storage_key = COALESCE($2, converted_pdf_storage_key),
                    updated_at = NOW()
                WHERE id = $3::uuid
                """,
                markdown_storage_key,
                converted_pdf_storage_key,
                ingestion_id,
            )
        if not _matched_row(result):
            return False
        logger.info(
            f"Ingestion {ingestion_id} parsed -> markdown_storage_key={markdown_storage_key}"
        )
        return True

    async def update_parse_metadata(self, ingestion_id: str, metadata: dict[str, Any]) -> None:
        """Stores the parser's usage and flags (cost guards, pages per engine) as JSON."""
        pool = await self.get_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                UPDATE ingestions
                SET parse_metadata = $1::jsonb,
                    updated_at = NOW()
                WHERE id = $2::uuid
                """,
                json.dumps(metadata, default=str),
                ingestion_id,
            )


db_service = DatabaseService()
