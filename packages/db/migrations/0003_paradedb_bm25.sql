-- ParadeDB pg_search: BM25 keyword search over chunks and active claims.
-- Requires a Postgres image that ships pg_search (see docker-compose.yml).
CREATE EXTENSION IF NOT EXISTS pg_search;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chunks_bm25_idx" ON "chunks"
USING bm25 ("id", "workspace_id", "heading_path", "raw_text")
WITH (key_field = 'id');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memory_claims_bm25_idx" ON "memory_claims"
USING bm25 ("id", "workspace_id", "content")
WITH (key_field = 'id')
WHERE "status" = 'active';
