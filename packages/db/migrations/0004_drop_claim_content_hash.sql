DROP INDEX "memory_claims_source_hash_idx";--> statement-breakpoint
ALTER TABLE "memory_claims" DROP COLUMN "content_hash";