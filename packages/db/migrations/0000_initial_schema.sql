CREATE TYPE "public"."chunk_status" AS ENUM('pending', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."claim_kind" AS ENUM('fact', 'preference', 'decision', 'goal');--> statement-breakpoint
CREATE TYPE "public"."claim_status" AS ENUM('pending_review', 'active', 'superseded', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."dreaming_mode" AS ENUM('dynamic', 'instant');--> statement-breakpoint
CREATE TYPE "public"."ingestion_operation" AS ENUM('create', 'append', 'replace');--> statement-breakpoint
CREATE TYPE "public"."ingestion_status" AS ENUM('queued', 'parsing', 'chunking', 'indexing', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."memory_relation" AS ENUM('UPDATES', 'EXTENDS', 'SUPPORTS', 'CONTRADICTS', 'DERIVES', 'MENTIONS');--> statement-breakpoint
CREATE TYPE "public"."org_role" AS ENUM('owner', 'admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."parsing_tier" AS ENUM('balanced', 'max');--> statement-breakpoint
CREATE TYPE "public"."source_type" AS ENUM('binary_document', 'text_file', 'inline_text');--> statement-breakpoint
CREATE TYPE "public"."workspace_role" AS ENUM('viewer', 'editor', 'admin');--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"canonical_name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"type" text DEFAULT 'concept' NOT NULL,
	"aliases" text[] DEFAULT '{}' NOT NULL,
	"embedding" vector(768),
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entities_id_ws_key" UNIQUE("id","workspace_id"),
	CONSTRAINT "entities_ws_norm_name_key" UNIQUE("workspace_id","normalized_name")
);
--> statement-breakpoint
CREATE TABLE "entity_relationships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subject_entity_id" uuid NOT NULL,
	"predicate" text NOT NULL,
	"object_entity_id" uuid,
	"object_literal" text,
	"context" text,
	"reason" text,
	"source_claim_id" uuid NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"valid_at" timestamp with time zone,
	"invalid_at" timestamp with time zone,
	"tx_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tx_expired_at" timestamp with time zone,
	CONSTRAINT "entity_rel_object_xor_check" CHECK (("entity_relationships"."object_entity_id" IS NOT NULL) <> ("entity_relationships"."object_literal" IS NOT NULL)),
	CONSTRAINT "entity_rel_no_self_loop_check" CHECK ("entity_relationships"."subject_entity_id" IS DISTINCT FROM "entity_relationships"."object_entity_id"),
	CONSTRAINT "entity_rel_confidence_check" CHECK ("entity_relationships"."confidence" >= 0.0 AND "entity_relationships"."confidence" <= 1.0),
	CONSTRAINT "entity_rel_valid_interval_check" CHECK ("entity_relationships"."invalid_at" IS NULL OR "entity_relationships"."valid_at" IS NULL OR "entity_relationships"."invalid_at" >= "entity_relationships"."valid_at"),
	CONSTRAINT "entity_rel_tx_interval_check" CHECK ("entity_relationships"."tx_expired_at" IS NULL OR "entity_relationships"."tx_expired_at" >= "entity_relationships"."tx_created_at")
);
--> statement-breakpoint
CREATE TABLE "chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"ingestion_id" uuid NOT NULL,
	"chunk_index" integer NOT NULL,
	"chunk_start_offset" integer DEFAULT 0 NOT NULL,
	"chunk_end_offset" integer NOT NULL,
	"raw_text" text NOT NULL,
	"heading_path" text,
	"status" "chunk_status" DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chunks_ingestion_chunk_key" UNIQUE("ingestion_id","chunk_index"),
	CONSTRAINT "chunks_offsets_check" CHECK ("chunks"."chunk_index" >= 0 AND "chunks"."chunk_start_offset" >= 0 AND "chunks"."chunk_end_offset" >= "chunks"."chunk_start_offset")
);
--> statement-breakpoint
CREATE TABLE "evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"claim_id" uuid NOT NULL,
	"chunk_id" uuid NOT NULL,
	"start_offset" integer,
	"end_offset" integer,
	"excerpt" text NOT NULL,
	"bboxes" jsonb,
	"confidence" real DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_confidence_check" CHECK ("evidence"."confidence" >= 0.0 AND "evidence"."confidence" <= 1.0),
	CONSTRAINT "evidence_offsets_check" CHECK (("evidence"."start_offset" IS NULL AND "evidence"."end_offset" IS NULL) OR ("evidence"."start_offset" >= 0 AND "evidence"."end_offset" >= "evidence"."start_offset"))
);
--> statement-breakpoint
CREATE TABLE "memory_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"content" text NOT NULL,
	"kind" "claim_kind" NOT NULL,
	"status" "claim_status" DEFAULT 'pending_review' NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"categories" text[],
	"content_hash" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"embedding" vector(768),
	"occurred_at" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_claims_id_ws_key" UNIQUE("id","workspace_id"),
	CONSTRAINT "memory_claims_confidence_check" CHECK ("memory_claims"."confidence" >= 0.0 AND "memory_claims"."confidence" <= 1.0)
);
--> statement-breakpoint
CREATE TABLE "memory_relationships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_claim_id" uuid NOT NULL,
	"target_claim_id" uuid NOT NULL,
	"relation" "memory_relation" NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"reason" text,
	"valid_at" timestamp with time zone,
	"invalid_at" timestamp with time zone,
	"tx_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tx_expired_at" timestamp with time zone,
	CONSTRAINT "memory_rel_no_self_loop_check" CHECK ("memory_relationships"."source_claim_id" <> "memory_relationships"."target_claim_id"),
	CONSTRAINT "memory_rel_confidence_check" CHECK ("memory_relationships"."confidence" >= 0.0 AND "memory_relationships"."confidence" <= 1.0),
	CONSTRAINT "memory_rel_valid_interval_check" CHECK ("memory_relationships"."invalid_at" IS NULL OR "memory_relationships"."valid_at" IS NULL OR "memory_relationships"."invalid_at" >= "memory_relationships"."valid_at"),
	CONSTRAINT "memory_rel_tx_interval_check" CHECK ("memory_relationships"."tx_expired_at" IS NULL OR "memory_relationships"."tx_expired_at" >= "memory_relationships"."tx_created_at")
);
--> statement-breakpoint
CREATE TABLE "org_memberships" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" "org_role" DEFAULT 'member' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_memberships_pkey" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "orgs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_permissions" (
	"workspace_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" "workspace_role" DEFAULT 'viewer' NOT NULL,
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_permissions_pkey" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_org_id_slug_key" UNIQUE("org_id","slug"),
	CONSTRAINT "workspaces_id_org_id_key" UNIQUE("id","org_id")
);
--> statement-breakpoint
CREATE TABLE "ingestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by_user_id" text,
	"operation" "ingestion_operation" DEFAULT 'create' NOT NULL,
	"source_type" "source_type" NOT NULL,
	"raw_text" text,
	"file_name" text,
	"mime_type" text,
	"file_size_bytes" bigint,
	"file_hash" text,
	"raw_storage_key" text,
	"converted_pdf_storage_key" text,
	"markdown_storage_key" text,
	"status" "ingestion_status" DEFAULT 'queued' NOT NULL,
	"dreaming" "dreaming_mode" DEFAULT 'dynamic' NOT NULL,
	"parsing_tier" "parsing_tier",
	"parse_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error_message" text,
	"total_chunks" integer DEFAULT 0 NOT NULL,
	"processed_chunks" integer DEFAULT 0 NOT NULL,
	"failed_chunks" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "ingestions_id_source_key" UNIQUE("id","source_id"),
	CONSTRAINT "ingestions_chunk_counts_check" CHECK ("ingestions"."total_chunks" >= 0 AND "ingestions"."processed_chunks" >= 0 AND "ingestions"."failed_chunks" >= 0),
	CONSTRAINT "ingestions_payload_check" CHECK (("ingestions"."source_type" = 'inline_text' AND "ingestions"."raw_text" IS NOT NULL AND "ingestions"."raw_storage_key" IS NULL) OR ("ingestions"."source_type" IN ('binary_document', 'text_file') AND "ingestions"."raw_storage_key" IS NOT NULL AND "ingestions"."raw_text" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"custom_id" text,
	"created_by_user_id" text,
	"title" text,
	"summary" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sources_id_ws_key" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "entities" ADD CONSTRAINT "fk_entities_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_relationships" ADD CONSTRAINT "fk_entity_rel_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_relationships" ADD CONSTRAINT "fk_entity_rel_subject" FOREIGN KEY ("subject_entity_id","workspace_id") REFERENCES "public"."entities"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_relationships" ADD CONSTRAINT "fk_entity_rel_object" FOREIGN KEY ("object_entity_id","workspace_id") REFERENCES "public"."entities"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_relationships" ADD CONSTRAINT "fk_entity_rel_source_claim" FOREIGN KEY ("source_claim_id","workspace_id") REFERENCES "public"."memory_claims"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "fk_chunks_ingestion" FOREIGN KEY ("ingestion_id","source_id") REFERENCES "public"."ingestions"("id","source_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "fk_chunks_source" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "fk_chunks_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_claim_id_memory_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."memory_claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_chunk_id_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_claims" ADD CONSTRAINT "fk_claims_source" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_claims" ADD CONSTRAINT "fk_claims_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_relationships" ADD CONSTRAINT "fk_memory_rel_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_relationships" ADD CONSTRAINT "fk_memory_rel_source" FOREIGN KEY ("source_claim_id","workspace_id") REFERENCES "public"."memory_claims"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_relationships" ADD CONSTRAINT "fk_memory_rel_target" FOREIGN KEY ("target_claim_id","workspace_id") REFERENCES "public"."memory_claims"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_memberships" ADD CONSTRAINT "org_memberships_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_memberships" ADD CONSTRAINT "org_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_permissions" ADD CONSTRAINT "workspace_permissions_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_permissions" ADD CONSTRAINT "fk_workspace_perms_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_permissions" ADD CONSTRAINT "fk_workspace_perms_member" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."org_memberships"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestions" ADD CONSTRAINT "ingestions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestions" ADD CONSTRAINT "fk_ingestion_source" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestions" ADD CONSTRAINT "fk_ingestion_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "fk_sources_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_key" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "entities_scope_type_idx" ON "entities" USING btree ("org_id","workspace_id","type");--> statement-breakpoint
CREATE INDEX "entities_aliases_gin_idx" ON "entities" USING gin ("aliases");--> statement-breakpoint
CREATE INDEX "entities_embedding_hnsw_idx" ON "entities" USING hnsw ("embedding" vector_cosine_ops) WHERE "entities"."embedding" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "entity_rel_ws_subject_pred_idx" ON "entity_relationships" USING btree ("workspace_id","subject_entity_id","predicate");--> statement-breakpoint
CREATE INDEX "entity_rel_ws_object_idx" ON "entity_relationships" USING btree ("workspace_id","object_entity_id");--> statement-breakpoint
CREATE INDEX "entity_rel_source_claim_idx" ON "entity_relationships" USING btree ("source_claim_id");--> statement-breakpoint
CREATE INDEX "entity_rel_scope_idx" ON "entity_relationships" USING btree ("org_id","workspace_id");--> statement-breakpoint
CREATE INDEX "chunks_source_created_idx" ON "chunks" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE INDEX "chunks_scope_status_idx" ON "chunks" USING btree ("org_id","workspace_id","status");--> statement-breakpoint
CREATE INDEX "evidence_claim_id_idx" ON "evidence" USING btree ("claim_id");--> statement-breakpoint
CREATE INDEX "evidence_chunk_id_idx" ON "evidence" USING btree ("chunk_id");--> statement-breakpoint
CREATE INDEX "memory_claims_scope_status_recorded_idx" ON "memory_claims" USING btree ("org_id","workspace_id","status","recorded_at");--> statement-breakpoint
CREATE INDEX "memory_claims_source_idx" ON "memory_claims" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "memory_claims_source_hash_idx" ON "memory_claims" USING btree ("source_id","content_hash") WHERE "memory_claims"."status" = 'active';--> statement-breakpoint
CREATE INDEX "memory_claims_metadata_gin_idx" ON "memory_claims" USING gin ("metadata" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "memory_claims_content_fts_idx" ON "memory_claims" USING gin (to_tsvector('english', "content"));--> statement-breakpoint
CREATE INDEX "memory_claims_embedding_hnsw_idx" ON "memory_claims" USING hnsw ("embedding" vector_cosine_ops) WHERE "memory_claims"."status" = 'active' AND "memory_claims"."embedding" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "memory_rel_source_idx" ON "memory_relationships" USING btree ("source_claim_id");--> statement-breakpoint
CREATE INDEX "memory_rel_target_idx" ON "memory_relationships" USING btree ("target_claim_id");--> statement-breakpoint
CREATE INDEX "memory_rel_scope_relation_idx" ON "memory_relationships" USING btree ("org_id","workspace_id","relation");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_rel_active_pair_idx" ON "memory_relationships" USING btree ("source_claim_id","target_claim_id","relation") WHERE "memory_relationships"."tx_expired_at" IS NULL;--> statement-breakpoint
CREATE INDEX "org_memberships_user_id_idx" ON "org_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_memberships_single_owner_idx" ON "org_memberships" USING btree ("org_id") WHERE "org_memberships"."role" = 'owner';--> statement-breakpoint
CREATE INDEX "workspace_permissions_org_user_idx" ON "workspace_permissions" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "workspace_permissions_user_id_idx" ON "workspace_permissions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "workspace_permissions_granted_by_idx" ON "workspace_permissions" USING btree ("granted_by");--> statement-breakpoint
CREATE UNIQUE INDEX "workspaces_single_default_idx" ON "workspaces" USING btree ("org_id") WHERE "workspaces"."is_default" = true;--> statement-breakpoint
CREATE INDEX "ingestions_source_created_idx" ON "ingestions" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE INDEX "ingestions_scope_status_created_idx" ON "ingestions" USING btree ("org_id","workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "ingestions_ws_file_hash_cache_idx" ON "ingestions" USING btree ("workspace_id","file_hash");--> statement-breakpoint
CREATE INDEX "ingestions_created_by_idx" ON "ingestions" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ingestions_source_file_hash_idx" ON "ingestions" USING btree ("source_id","file_hash") WHERE "ingestions"."file_hash" IS NOT NULL AND "ingestions"."status" <> 'failed';--> statement-breakpoint
CREATE INDEX "sources_scope_updated_idx" ON "sources" USING btree ("org_id","workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "sources_created_by_idx" ON "sources" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "sources_metadata_gin_idx" ON "sources" USING gin ("metadata" jsonb_path_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "sources_ws_custom_id_idx" ON "sources" USING btree ("workspace_id","custom_id") WHERE "sources"."custom_id" IS NOT NULL;
