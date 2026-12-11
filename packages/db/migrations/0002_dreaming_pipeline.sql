CREATE TYPE "public"."chunk_dream_status" AS ENUM('pending', 'queued', 'filtered', 'consolidated', 'skipped', 'failed');--> statement-breakpoint
CREATE TYPE "public"."dreaming_status" AS ENUM('pending', 'queued', 'dreaming', 'completed', 'skipped', 'failed');--> statement-breakpoint
CREATE TYPE "public"."task_type" AS ENUM('memory', 'only_rag');--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embedding" vector(768);--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "dream_status" "chunk_dream_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "dream_score" real;--> statement-breakpoint
ALTER TABLE "memory_claims" ADD COLUMN "forget_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ingestions" ADD COLUMN "task_type" "task_type" DEFAULT 'memory' NOT NULL;--> statement-breakpoint
ALTER TABLE "ingestions" ADD COLUMN "dreaming_status" "dreaming_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "last_ingested_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "chunks_source_dream_status_idx" ON "chunks" USING btree ("source_id","dream_status");--> statement-breakpoint
CREATE INDEX "chunks_embedding_hnsw_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops) WHERE "chunks"."embedding" IS NOT NULL;
