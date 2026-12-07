import { pgEnum } from "drizzle-orm/pg-core";

// ==========================================
// Postgres enums (see docs/schema.dbml)
// ==========================================

export const orgRoleEnum = pgEnum("org_role", ["owner", "admin", "member"]);

export const workspaceRoleEnum = pgEnum("workspace_role", [
  "viewer",
  "editor",
  "admin",
]);

export const ingestionOperationEnum = pgEnum("ingestion_operation", [
  "create",
  "append",
  "replace",
]);

export const sourceTypeEnum = pgEnum("source_type", [
  "binary_document",
  "text_file",
  "inline_text",
]);

export const parsingTierEnum = pgEnum("parsing_tier", ["balanced", "max"]);

export const dreamingModeEnum = pgEnum("dreaming_mode", ["dynamic", "instant"]);

export const ingestionStatusEnum = pgEnum("ingestion_status", [
  "queued",
  "parsing",
  "chunking",
  "indexing",
  "completed",
  "failed",
]);

export const chunkStatusEnum = pgEnum("chunk_status", [
  "pending",
  "completed",
  "failed",
]);

export const claimKindEnum = pgEnum("claim_kind", [
  "fact",
  "preference",
  "decision",
  "goal",
]);

export const claimStatusEnum = pgEnum("claim_status", [
  "pending_review",
  "active",
  "superseded",
  "deleted",
]);

export const memoryRelationEnum = pgEnum("memory_relation", [
  "UPDATES",
  "EXTENDS",
  "SUPPORTS",
  "CONTRADICTS",
  "DERIVES",
  "MENTIONS",
]);

export type OrgRole = (typeof orgRoleEnum.enumValues)[number];
export type WorkspaceRole = (typeof workspaceRoleEnum.enumValues)[number];
export type IngestionStatus = (typeof ingestionStatusEnum.enumValues)[number];
export type ClaimKind = (typeof claimKindEnum.enumValues)[number];
export type MemoryRelation = (typeof memoryRelationEnum.enumValues)[number];
