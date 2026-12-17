# Whimsync Core — Agent Coding Rules (`packages/core`)

Instructions for AI coding agents developing shared contracts, queue payload types, cognitive Zod schemas, and S3 utilities in `packages/core`.

---

## 1. Responsibilities & Exports
- **Queue Payload Contracts (`src/queue/jobs.ts`):** Authoritative interfaces for BullMQ jobs (`DocumentParsingJobData`, `ChunkingJobData`, `ChunkExtractionJobData`), all scoped by `orgId`, `workspaceId`, `sourceId` and `ingestionId`. Any changes here break cross-service communication (`apps/api`, `apps/worker`, `apps/extractor`).
- **Cognitive Extraction Schemas (`src/cognitive/index.ts`):** Zod schemas (`CognitiveExtractionResultSchema`, `ProposedClaimSchema`, `ProposedMutationSchema`). Claim kinds come from `CLAIM_KINDS`, which must match the `claim_kind` Postgres enum. Exported as standard JSON Schema via Zod v4's native `z.toJSONSchema` (`CognitiveExtractionResultJsonSchema`) for Gemini structured inference. Do not use `zod-to-json-schema`: it does not support Zod v4 and silently emits an empty schema.
- **Chunk Size (`src/chunking/index.ts`):** `CHUNK_SIZE` is the max characters per chunk for the worker splitters and the API fast-path limit (`FAST_PATH_CHAR_LIMIT`).
- **S3 Storage Service (`src/services/storageService.ts`):** Shared Claim Check Pattern client for MinIO/S3.

---

## 2. Invariants & Rules
- **Backward Compatibility:** Never rename or remove fields in queue job interfaces without updating consumers across both Bun (`apps/worker`) and Python (`apps/extractor/src/schemas/queue_jobs.py`).
- **Pure Library:** `packages/core` must not import from `@whimsync/db`, `apps/api`, or `apps/worker`. It is a zero-dependency foundation package.
- **Commands:** Run `bun run typecheck` and `bun run lint` from repository root after editing.

---

## Review guidelines

- **Pure Dependency Boundary:** Flag any import from `@whimsync/db`, `apps/api`, or `apps/worker` inside `packages/core`.
- **JSON Schema Compatibility:** Flag `zod-to-json-schema` usage; cognitive schemas must use Zod v4's `z.toJSONSchema` so Gemini structured output schemas are not emitted empty.
- **Downstream Queue & Constant Impact:** Any edit to `src/queue/jobs.ts`, `src/queue/constants.ts`, `CLAIM_KINDS`, or `CHUNK_SIZE` must be cross-checked against `apps/api`, `apps/worker`, `packages/db/src/schema/enums.ts`, and Python `apps/extractor/src/schemas/queue_jobs.py`.
