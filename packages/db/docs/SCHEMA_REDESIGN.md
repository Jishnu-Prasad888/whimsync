# Whimsync Database Schema Redesign (`schema.dbml`)

> **Design Specification & Rationale**
> Documents every structural change made in [`schema.dbml`](./schema.dbml) relative to the current Drizzle ORM schema in [`src/schema/`](../src/schema/index.ts) and migrations (`0000`–`0009`).
> **Status:** Implemented in [`src/schema/`](../src/schema/index.ts) with a fresh baseline migration in [`migrations/`](../migrations) (`0000_initial_schema.sql`), replacing `0000`–`0009`.

---

## 1. High-Level Architecture

```mermaid
erDiagram
    users ||--o{ org_memberships : "has"
    orgs ||--o{ org_memberships : "contains"
    orgs ||--o{ workspaces : "owns"
    workspaces ||--o{ workspace_permissions : "scopes"
    org_memberships ||--o{ workspace_permissions : "grants"

    workspaces ||--o{ sources : "contains"
    sources ||--o{ ingestions : "receives"
    ingestions ||--o{ chunks : "splits into"
    sources ||--o{ memory_claims : "owns"

    memory_claims ||--o{ memory_relationships : "links"
    memory_claims ||--o{ evidence : "cited by"
    chunks ||--o{ evidence : "supports"

    workspaces ||--o{ entities : "contains"
    entities ||--o{ entity_relationships : "connects"
    memory_claims ||--o{ entity_relationships : "grounds"
```

### Core Design Principles Applied
1. **Strict Same-Org / Same-Workspace Isolation at the DB Layer:** Child tables carry `(workspace_id, org_id)` and reference `workspaces.(id, org_id)` via composite foreign keys, while relationships reference `(claim_id, workspace_id)` and `(entity_id, workspace_id)`—making cross-tenant or cross-workspace links impossible in PostgreSQL.
2. **Immutable Surrogate `uuid` PKs + Optional Human Identifiers:** Avoids using mutable strings (`name`, `slug`, `custom_id`) as primary/foreign keys so renames never cascade across millions of rows and B-tree indexes stay compact.
3. **Authorship Protection (`ON DELETE SET NULL`) vs. Data Ownership (`ON DELETE CASCADE`):** Deleting a user removes their `org_memberships` and `workspace_permissions`, but sets `created_by_user_id = NULL` on `sources` and `ingestions` so shared organization knowledge is never wiped out. Deleting a `source` cascades cleanly to all its `ingestions`, `chunks`, `memory_claims`, `evidence`, and `entity_relationships`.
4. **Index Hygiene (Zero Redundancy, Scoped Prefixes, Partial & GIN/HNSW Indexes):** Drops redundant prefix indexes and unscoped global single-column indexes; adds composite B-tree indexes aligned to real query predicates, `GIN (jsonb_path_ops)` for JSON filtering, `GIN` full-text search, and partial HNSW indexes (`WHERE status = 'active'`).
5. **Typed Constraints Over Free-Form Text:** Converts fixed state machines and finite categories to PostgreSQL `Enum`s while leaving intentionally open-ended LLM labels (`entities.type`, `entity_relationships.predicate`) as `text`.

---

## 2. Table Rename & Evolution Summary

| Legacy Schema (`src/schema/`) | Redesigned DBML (`schema.dbml`) | Key Structural Change |
|---|---|---|
| `users` | `users` | `image` -> `avatar_url`, provider-agnostic ID note, lowercase email guidance |
| `orgs` | `orgs` | Added `updated_at` |
| `org_memberships` | `org_memberships` | `role` -> `org_role` enum, FK `user_id > users.id`, single-owner partial unique index, `updated_at` |
| `namespaces` | `workspaces` | Renamed; added surrogate `id uuid [pk]`, `slug`, `description`, `is_default`, `updated_at`; removed redundant `org_id` index |
| `namespace_permissions` | `workspace_permissions` | Renamed; replaced `can_read`/`can_write` with `workspace_role` enum; added composite FKs to `workspaces` and `org_memberships` + `granted_by` |
| *(missing)* | `sources` | **New table:** persistent logical container/thread supporting `id` & per-workspace `custom_id` appends/updates |
| `ingestion_records` | `ingestions` | Renamed; child of `sources` (`operation`: `create` \| `append` \| `replace`), file metadata, `dreaming`, 6-state `ingestion_status`, parse-cache index |
| `episodes` | `chunks` | Renamed; non-null `(org_id, workspace_id, source_id, ingestion_id)`, dropped redundant `user_id`/`session_id` |
| `memory_claims` | `memory_claims` | Owned by `source_id` (`CASCADE`), enum `kind`/`status`, inline `embedding vector(768)` + partial HNSW, FTS & metadata GIN |
| `memory_relationships` | `memory_relationships` | Enum `relation`, `(org_id, workspace_id)` + composite claim FKs preventing cross-workspace edges, partial unique active-edge index |
| `evidence` | `evidence` | `episode_id` -> `chunk_id`, offset & confidence `CHECK` constraints |
| `entities` | `entities` | Workspace-scoped (dropped `user_id`), added `normalized_name`, `aliases` GIN, optional inline `embedding vector(768)` |
| `entity_relationships` | `entity_relationships` | Added `(org_id, workspace_id)` + composite FKs, renamed `scope` -> `context` & `rationale` -> `reason`, object XOR `CHECK` |
| `vectors` | *(removed)* | Eliminated polymorphic table in favor of inline `embedding vector(768)` on `memory_claims` and `entities` |

---

## 3. Detailed Changes & Rationale by Section

### Section 1: Auth & Multi-Tenancy

#### `users`
- **Renamed `image` -> `avatar_url`:** Clearer format expectation.
- **Kept `id text [pk]` (provider-agnostic):** Supports both Clerk IDs (`user_2...`) in hosted deployments and local/OIDC IDs in self-hosted deployments.
- **Email uniqueness note:** Recommends storing lowercase emails and enforcing case-insensitive uniqueness (`citext` or `UNIQUE INDEX ON (lower(email))`).

#### `orgs`
- **Kept `id uuid [pk]` without `slug`:** Because personal orgs are auto-provisioned (`"<Name>'s Org"` / `"My Org"`), identifying orgs by `uuid` PK avoids slug collision suffix generation while `x-tenant-id` already passes `org.id`.
- **Added `updated_at`:** Previously missing audit timestamp.

#### `org_memberships`
- **Added `FK user_id > users.id [delete: cascade]`:** Previously `user_id` had no DB-level FK to `users`, allowing orphaned memberships if a user was deleted.
- **Converted `role` to `Enum org_role` (`owner`, `admin`, `member`):** Prevents invalid role strings at the database level.
- **Single-owner invariant:** Documented partial unique index `CREATE UNIQUE INDEX org_memberships_single_owner_idx ON org_memberships (org_id) WHERE role = 'owner';` to enforce the business rule of one owner per organization.
- **Added `updated_at`:** Tracks role promotions/demotions.

#### `workspaces` *(renamed from `namespaces`)*
- **Terminology alignment:** Renamed `namespaces` -> `workspaces` (plural, matching `users` and `orgs`) to reflect workspace-level isolation inside an org.
- **Surrogate `id uuid [pk]` + `(org_id, slug)` unique:** Previously `namespaces` used `(org_id, name)` as its PK, which made renaming a workspace break child references and bloated multi-column indexes with variable-length strings. Now `id uuid` is immutable across renames, `name` is freely editable, and `(org_id, slug)` gives clean API/SDK ergonomics (e.g. `default`, `engineering`).
- **Added `UNIQUE (id, org_id)` (`workspaces_id_org_id_key`):** Enables composite foreign keys `(workspace_id, org_id) > workspaces.(id, org_id)` on all child tables so no record can ever reference a workspace from a different org.
- **Added `description`, `is_default`, `updated_at`:** Plus partial unique index `WHERE is_default = true` per `org_id`.
- **Removed redundant `namespaces_org_id_idx`:** `(org_id, slug)` already starts with `org_id`.

#### `workspace_permissions` *(renamed from `namespace_permissions`)*
- **Replaced `can_read`/`can_write` booleans with `Enum workspace_role` (`viewer`, `editor`, `admin`):** Eliminates impossible/dead states (`can_read = false, can_write = true` or `false/false`) and scales cleanly for workspace management.
- **Added two composite foreign keys:**
  - `(workspace_id, org_id) > workspaces.(id, org_id) [delete: cascade]`
  - `(org_id, user_id) > org_memberships.(org_id, user_id) [delete: cascade]`
  - **Why `org_id` is on both `workspaces` and `workspace_permissions`:** Guarantees at the PostgreSQL level that permissions can **only** be granted to an existing member of the **same org** that owns the workspace—and kicking a user out of `org_memberships` automatically deletes all their `workspace_permissions` in that org without affecting their permissions in other orgs.
- **Added `granted_by` (`FK -> users.id [delete: set null]` + `workspace_permissions_granted_by_idx`):** Audit trail of who granted access, indexed so user deletion never sequential-scans `workspace_permissions`.
- **Removed redundant `namespace_permissions_org_ns_idx`:** `(workspace_id, user_id)` PK and `(org_id, user_id)` index cover actual query patterns.

---

### Section 2: Sources & Ingestions

#### Why `sources` Was Introduced (Separating Container from Job Runs)
Previously, `ingestion_records` mixed two concepts: a **logical container/thread** and a **single ingestion job**. Reusing one `ingestion_records` row across iterative appends (e.g., ongoing chat turns or updated docs) would overwrite `raw_text`, `status`, `error_message`, `file_hash`, and `total_chunks`, and collide on `(source_ingestion_id, chunk_index = 0)`.

Splitting **`sources`** from **`ingestions`** enables Supermemory-style incremental ingestion cleanly:
- **`sources`** holds persistent identity (`id`, optional per-workspace `custom_id`), `title`, `summary` (moved from `ingestion_records.document_summary`), and canonical `metadata`.
- **`ingestions`** records every individual `create`, `append`, or `replace` run against a `source`.
- **Collapsing `entity_key` + `session_id` into `sources.custom_id`:** Ongoing sessions and external subject handles (e.g. `chat_session_1`, `customer:123`) are modeled directly as `sources` with `custom_id` (`UNIQUE (workspace_id, custom_id) WHERE custom_id IS NOT NULL`), removing redundant `session_id` and `entity_key` columns/indexes across downstream tables.

#### Authorship & API-Key Compatibility (`created_by_user_id`)
- Replaced non-null `user_id` with nullable `created_by_user_id > users.id [delete: set null]` on `sources` and `ingestions`:
  - Works in **hosted Clerk** (stores dashboard user), **self-hosted/headless/API-key** pipelines (can be `NULL`), and **user deletion** (preserves org knowledge instead of cascading deletes).

#### `ingestions` *(renamed from `ingestion_records`)*
- **Added `source_id` + composite FK `(source_id, workspace_id) > sources.(id, workspace_id) [delete: cascade]`** and **`Enum ingestion_operation` (`create`, `append`, `replace`)**.
- **Cleaned up storage & text fields:** `storage_key` -> `raw_storage_key` (symmetrical with `converted_pdf_storage_key` and `markdown_storage_key`); `raw_text_inline` -> `raw_text`. Kept as 3 columns instead of an `ingestion_artifacts` child table because there are at most 3 fixed 1:1 slots per ingestion.
- **Added typed file metadata:** `file_name`, `mime_type`, `file_size_bytes bigint` (which the upload endpoint already validates at ingest time).
- **Added `dreaming` (`Enum dreaming_mode`: `dynamic` [default], `instant`).**
- **Streamlined `Enum ingestion_status`:** `queued` (default), `parsing`, `chunking`, `indexing`, `completed`, `failed`.
- **Converted `parsing_tier` to `Enum parsing_tier` (`balanced`, `max`).**
- **Added `error_message` and `completed_at`:** Captures failure reasons and completion timestamps.
- **`metadata` placement (and why no metadata on `ingestions`):** `sources` and `ingestions` are created together in the same API transaction before jobs are enqueued. `sources.metadata` is the source-level truth (indexed with `GIN jsonb_path_ops`) and is propagated onto `memory_claims.metadata` so vector retrieval never needs a join back to `sources` or `ingestions`. Keeping `ingestions` free of duplicate user `metadata` avoids maintaining a redundant GIN index; `parse_metadata` remains strictly internal parser telemetry.
- **Dual `file_hash` indexing for integrity + cost savings:**
  - Partial unique index `(source_id, file_hash) WHERE file_hash IS NOT NULL AND status <> 'failed'` prevents accidental duplicate uploads to the same source while allowing retries if a prior run failed.
  - Non-unique index `(workspace_id, file_hash)` (`ingestions_ws_file_hash_cache_idx`) lets Stage 2 check whether identical bytes were already parsed in the workspace and reuse S3/MinIO Markdown artifacts without paying LlamaParse/VLM costs again.
- **Documented minimal `CHECK` constraints:** Non-negative chunk counters (`>= 0`) and `source_type` payload exclusivity (`inline_text` requires `raw_text` & `NULL` storage key; `binary_document`/`text_file` require `raw_storage_key` & `NULL` `raw_text`).

---

### Section 3: Memory Graph & Evidence

#### `chunks` *(renamed from `episodes`)*
- **Terminology alignment:** Matches `total_chunks`, `processed_chunks`, `failed_chunks`, `chunk_index`, and `ingestion_status = 'chunking'`.
- **Fixed missing scope & nullable parent:** Made `org_id`, `workspace_id`, `source_id`, and `ingestion_id` (`formerly source_ingestion_id`) all `NOT NULL` with composite FKs guaranteeing `chunks` match their `ingestion` and `source` within the same workspace.
- **Removed redundant `user_id` & `session_id`:** Inherited via `source_id` / `ingestion_id`.
- **Added `error_message` & `updated_at`**, plus non-negative offset bounds `CHECK`.
- **Added `offsets_approximate`** *(during implementation)*: offsets are `NOT NULL`, but the chunker cannot always find a chunk's exact text in the source (reformatted code or JSON). Such chunks get an estimated, in-bounds span and this flag, so citation highlighting can tell exact spans from estimates.

#### `memory_claims`
- **Source ownership (`source_id [delete: cascade]`):** Every claim belongs to an owning `source` (`(source_id, workspace_id) > sources.(id, workspace_id) [delete: cascade]`), so deleting a `source` cleanly cascades and deletes all its claims, edges, evidence, and embeddings.
  - *Implementation implication:* Claim `content_hash` deduplication (`mutationEngine.ts`) should scope to `(source_id, content_hash)` rather than workspace-wide so deleting Source A never wipes claims owned by Source B.
- **Converted `kind` (`claim_kind`) and `status` (`claim_status`) to Enums.**
- **Removed `created_by_user_id`:** Authorship is tracked at the `sources` and `ingestions` level, avoiding an extra column and B-tree index on every extracted claim.
- **Consolidated 8 legacy indexes into purpose-built scoped indexes:**
  - `(org_id, workspace_id, status, recorded_at)` — main scoped listing & `org_id` prefix coverage.
  - `source_id` — fast FK cascade deletes and per-source listings.
  - `(source_id, content_hash)` (recommended partial `WHERE status = 'active'`) — fast active-claim dedup.
  - `metadata` (`GIN jsonb_path_ops`) — join-free metadata filtering during retrieval.
  - `content` (`GIN to_tsvector('english', content)`) — prepares for Phase 4 hybrid full-text search.
  - `embedding vector(768)` (`HNSW vector_cosine_ops` partial `WHERE status = 'active' AND embedding IS NOT NULL`) — see Section 4/5 vector consolidation below.

#### `memory_relationships`
- **Same-workspace enforcement:** Added `org_id` + `workspace_id` and composite FKs `(source_claim_id, workspace_id)` and `(target_claim_id, workspace_id)` referencing `memory_claims.(id, workspace_id)`. Cross-workspace claim edges are rejected at the DB level.
- **Converted `relation` to `Enum memory_relation`**.
- **Index & duplicate protection:** Full `source_claim_id` (`memory_rel_source_idx`) and `target_claim_id` (`memory_rel_target_idx`) indexes keep FK cascades fast across both active and historical rows, while partial unique index `CREATE UNIQUE INDEX memory_rel_active_pair_idx ON memory_relationships (source_claim_id, target_claim_id, relation) WHERE tx_expired_at IS NULL;` prevents duplicate active edges.
- **Integrity `CHECK`s:** `source_claim_id <> target_claim_id`, confidence `[0, 1]`, and temporal interval ordering (`invalid_at >= valid_at`, `tx_expired_at >= tx_created_at`).

#### `evidence`
- **Renamed `episode_id` -> `chunk_id`** (matching `chunks`).
- **Added `CHECK` constraints:** Confidence `[0, 1]` and valid character offset spans (`(start_offset IS NULL AND end_offset IS NULL) OR (start_offset >= 0 AND end_offset >= start_offset)`).

---

### Section 4 & 5: Entity Knowledge Graph & Inline Vectors

#### Retired Polymorphic `vectors` Table (Option A)
Previously, `vectors` used an untyped `(entity_type, entity_id)` pair with **no foreign keys**, which caused two issues:
1. **Orphaned vectors:** Deleting a `source` or `memory_claims` row left stale 768-dim vectors in `vectors`.
2. **Join & HNSW filtering overhead:** Every search (`fetchCandidateClaims`) had to `LEFT JOIN vectors` while filtering `memory_claims.status = 'active'` and `workspace_id`, preventing partial HNSW indexing.

**Solution:** Moved `embedding vector(768)` inline onto `memory_claims` (and optionally `entities`). PostgreSQL automatically stores `vector(768)` (~3 KB) out-of-line in **TOAST**, so non-vector queries stay fast while vector searches gain:
- Zero joins on vector retrieval.
- Automatic vector cleanup on `ON DELETE CASCADE`.
- Partial HNSW index (`WHERE status = 'active' AND embedding IS NOT NULL`) so `superseded`/`deleted`/`pending_review` vectors stay out of the HNSW graph.

#### `entities`
- **Workspace-canonical ownership:** Replaced `tenant_id`, `namespace`, and `user_id` with `org_id` + `workspace_id` (`FK -> workspaces.(id, org_id) [delete: cascade]`). Entities are shared across a workspace rather than owned by a single user.
- **Case-insensitive deduplication (`normalized_name`):** Kept `canonical_name` for display casing (`"PostgreSQL"`) and added `normalized_name` (`"postgresql"`) with `UNIQUE (workspace_id, normalized_name)` so casing differences no longer create duplicate nodes.
- **Kept `type` as `text`:** Allows open-ended entity categories during LLM extraction.
- **Added `GIN (aliases)` index, `updated_at`, and optional inline `embedding vector(768)`** (with partial HNSW `WHERE embedding IS NOT NULL`).

#### `entity_relationships`
- **Added `(org_id, workspace_id)` + composite FKs:** Enforces `(subject_entity_id, workspace_id)`, `(object_entity_id, workspace_id)`, and `(source_claim_id, workspace_id)` so entity triples can never span workspaces.
- **Renamed `scope` -> `context` and `rationale` -> `reason`:** Eliminates ambiguity between tenant/workspace scope and relationship domain context, and aligns `reason` with `memory_relationships.reason`.
- **Object XOR & graph sanity `CHECK`s:**
  - `(object_entity_id IS NOT NULL) <> (object_literal IS NOT NULL)` — every triple targets either an entity node or a scalar literal, never neither and never both.
  - `subject_entity_id IS DISTINCT FROM object_entity_id` — prevents self-loop noise.
  - Confidence `[0, 1]` and bitemporal bounds checks.

---

## 4. Implementation Notes (When Applying to Drizzle & App Code)

When translating [`schema.dbml`](./schema.dbml) into Drizzle schemas and migrations later:
1. **PostgreSQL features to emit via SQL / Drizzle `.extraConfig`:**
   - Partial unique indexes (`org_memberships_single_owner_idx`, `workspaces_single_default_idx`, `sources_ws_custom_id_idx`, `ingestions_source_file_hash_idx`, `memory_rel_active_pair_idx`)
   - Partial HNSW indexes (`WHERE status = 'active' AND embedding IS NOT NULL` on `memory_claims`, `WHERE embedding IS NOT NULL` on `entities`)
   - GIN indexes (`jsonb_path_ops` on `sources.metadata` and `memory_claims.metadata`, FTS `to_tsvector('english', content)` on `memory_claims.content`, and `aliases` on `entities`)
   - Cross-column `CHECK` constraints (`check(...)` in Drizzle)
2. **Application code adjustments required at migration time:**
   - **API (`apps/api`):** Replace `namespaces` -> `workspaces`, `canRead`/`canWrite` -> `workspace_role`, `entityKey`/`sessionId` -> `sources.custom_id`; upsert `sources` + insert `ingestions` in one transaction before queueing; add Stage 2 S3 parse-cache lookup via `(workspace_id, file_hash)`.
   - **Worker (`apps/worker`):** Scope `memory_claims` `content_hash` deduplication to `(source_id, content_hash)`; propagate `sources.metadata` onto `memory_claims.metadata`; remove `LEFT JOIN vectors` in `claimPersistence.ts` and read/write `memory_claims.embedding` directly; extract real `occurred_at` timestamps so out-of-order historical ingestions don't supersede newer facts; map `context` & `reason` in `packages/core` cognitive schemas; seed `users`/`orgs`/`workspaces`/`sources` in worker test helpers.
   - **Extractor (`apps/extractor`):** Update SQL writes from `ingestion_records` to `ingestions` and populate `error_message` / `completed_at`.
