CREATE TYPE "public"."dropped_claim_reason" AS ENUM('unsupported', 'duplicate');--> statement-breakpoint
CREATE TABLE "dropped_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"ingestion_id" uuid NOT NULL,
	"ingestion_chunk_id" uuid,
	"content" text NOT NULL,
	"kind" "claim_kind" NOT NULL,
	"reason" "dropped_claim_reason" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dropped_claims" ADD CONSTRAINT "dropped_claims_ingestion_chunk_id_ingestion_chunks_id_fk" FOREIGN KEY ("ingestion_chunk_id") REFERENCES "public"."ingestion_chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dropped_claims" ADD CONSTRAINT "fk_dropped_claims_ingestion" FOREIGN KEY ("ingestion_id","source_id") REFERENCES "public"."ingestions"("id","source_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dropped_claims" ADD CONSTRAINT "fk_dropped_claims_source" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dropped_claims" ADD CONSTRAINT "fk_dropped_claims_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dropped_claims_ingestion_idx" ON "dropped_claims" USING btree ("ingestion_id");--> statement-breakpoint
CREATE INDEX "dropped_claims_slice_idx" ON "dropped_claims" USING btree ("ingestion_chunk_id");