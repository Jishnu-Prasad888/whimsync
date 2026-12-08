# Whimsync Background Worker (`@whimsync/worker`)

Asynchronous BullMQ worker engine running on Bun, orchestrating content chunking, LLM cognitive extraction, and atomic mutation evaluation.

---

## 1. Overview

`apps/worker` offloads heavy and non-deterministic workloads from the API:
1. **Chunking Pipeline:** Splits structured documents and raw text into granular chunks while computing exact character offsets.
2. **Cognitive Extraction & Mutation Engine:** Performs single-call Gemini extraction, buffers pending claims, and commits atomic status transitions against candidate prior claims.

---

## 2. Consumers & Queue Interfaces

### 1. Chunker Consumer (`chunkerConsumer.ts`)
- **Queue:** `chunking`
- **Payload:** `ChunkingJobData` (`orgId`, `workspaceId`, `sourceId`, `ingestionId`, `sourceType`, `storageKey`, `rawTextInline`, `fileExtension`)
- **Workflow:**
  1. Sets the ingestion to `chunking` and fetches source text (from MinIO or inline).
  2. Routes through `chunkerEngine`:
     - Markdown: Header-aware AST splitting preserving hierarchical `# Heading` paths.
     - Pure Code: AST-aware function/class boundary splitting across languages.
     - JSON: Object/array boundary-aware splitting.
     - Plain Text: Paragraph and sentence fallback splitting.
  3. Computes sequential monotonic character offsets (`chunkStartOffset`, `chunkEndOffset`). Chunks that cannot be located are placed directly after the previous chunk.
  4. Atomically batch inserts rows into `chunks` and advances the ingestion to `indexing` with `total_chunks`. Failures record `error_message` and `completed_at`.

### 2. Chunk Extraction Consumer (`extractionConsumer.ts`)
- **Queue:** `chunk-extraction`
- **Payload:** `ChunkExtractionJobData` (`orgId`, `workspaceId`, `sourceId`, `ingestionId`, `chunkId`, `rawText`, `chunkIndex`, offsets)
- **Workflow:**
  1. Loads the chunk (scoped to its workspace) and its source's `metadata`.
  2. Generates a 768-dim query embedding (`text-embedding-004`) for the chunk text.
  3. Retrieves the workspace's nearest active claims by `pgvector` cosine distance on the inline `memory_claims.embedding` (served by the partial HNSW index).
  4. Executes a single structured call to `gemini-2.5-flash` proposing claims (with optional `occurredAt`), relationship edges, entity quintuplets, and mutations.
  5. Durably writes proposed claims to `memory_claims` with `status = 'pending_review'`, their inline embeddings, and the source metadata.
  6. Invokes `mutationEngine` in one transaction:
     - Applies updates/deletes against active prior claims in the workspace (`status = 'superseded'`).
     - Deduplicates against the source's active claims via SHA-256 `contentHash`.
     - Flips new claims from `pending_review` -> `active`.
     - Inserts character offset ranges into `evidence`.
     - Inserts edges into `memory_relationships` (skipping duplicate active edges) and upserts entities by `normalized_name` before inserting quintuplets into `entity_relationships`.
     - Marks the chunk `completed` and advances the ingestion's counters; the ingestion becomes `completed` once every chunk is settled. Jobs that exhaust their retries mark the chunk `failed`.

### 3. Storage Sweep (`storageSweepConsumer.ts`)
- **Queue:** `storage-sweep`, fed by a BullMQ job scheduler (one per cluster, every `STORAGE_SWEEP_INTERVAL_MS`).
- **Why:** `replace` releases a deleted ingestion's objects right after its request commits (`releaseIngestionArtifacts` in `apps/api`), but some objects are written or left behind afterwards: a parser still running for the deleted ingestion, a failed best-effort delete, or an upload whose request died before its row was inserted.
- **Workflow (`storage/storageSweep.ts`):** Streams every key under `uploads/`, groups keys by ingestion ID (`uploads/{orgId}/{workspaceId}/{ingestionId}/...`), and for ingestions whose row no longer exists deletes the objects that are older than `STORAGE_SWEEP_GRACE_MS` and not referenced by any remaining ingestion (the parse cache shares keys). Keys outside that layout are left alone.

---

## 3. Environment Variables

| Variable | Description | Example / Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` |
| `REDIS_URL` | Redis connection string for BullMQ | `redis://localhost:6379` |
| `GEMINI_API_KEY` | Google Gemini API key | Required |
| `LLM_MODEL` | Gemini model for structured extraction | `gemini-2.5-flash` |
| `MINIO_ENDPOINT` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_USE_SSL` | MinIO SSL flag | `false` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |
| `STORAGE_SWEEP_INTERVAL_MS` | How often the orphaned-artifact sweep runs (`0` disables it) | `21600000` (6 h) |
| `STORAGE_SWEEP_GRACE_MS` | Minimum age of an object before the sweep may delete it | `3600000` (1 h) |

---

## 4. Development & Testing

```bash
# Run worker process in development mode with hot reload
bun run dev

# Run worker unit tests (chunkers, detectors, extractors)
bun test
```
