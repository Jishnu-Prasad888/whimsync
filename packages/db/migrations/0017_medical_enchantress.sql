CREATE TYPE "public"."memory_change_type" AS ENUM('created', 'replaced', 'retracted', 'expired', 'deleted');--> statement-breakpoint
CREATE TABLE "memory_changes" (
	"position" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "memory_changes_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"type" "memory_change_type" NOT NULL,
	"replaced_by_memory_id" uuid,
	"changed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_changes" ADD CONSTRAINT "fk_memory_changes_workspace" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_changes_workspace_position_idx" ON "memory_changes" USING btree ("workspace_id","position");--> statement-breakpoint
CREATE INDEX "memory_changes_changed_at_idx" ON "memory_changes" USING btree ("changed_at");