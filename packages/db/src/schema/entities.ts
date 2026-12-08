import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { EMBEDDING_DIMENSIONS, memoryClaims } from "./memories";
import { workspaces } from "./orgs";

// ==========================================
// 4. Entity Knowledge Graph
// ==========================================

/** Normalizes an entity name into its case-insensitive deduplication key. */
export function normalizeEntityName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Canonical entities, deduplicated per (workspace_id, normalized_name). */
export const entities = pgTable(
  "entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),

    // Display casing, e.g. 'PostgreSQL'
    canonicalName: text("canonical_name").notNull(),
    // Deduplication key produced by normalizeEntityName, e.g. 'postgresql'
    normalizedName: text("normalized_name").notNull(),
    // Open-ended category: 'person' | 'organization' | 'project' | 'tool' | 'concept' | ...
    type: text("type").notNull().default("concept"),
    aliases: text("aliases").array().notNull().default(sql`'{}'`),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),

    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("entities_id_ws_key").on(table.id, table.workspaceId),
    unique("entities_ws_norm_name_key").on(
      table.workspaceId,
      table.normalizedName,
    ),
    index("entities_scope_type_idx").on(
      table.orgId,
      table.workspaceId,
      table.type,
    ),
    index("entities_aliases_gin_idx").using("gin", table.aliases),
    index("entities_embedding_hnsw_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(sql`${table.embedding} IS NOT NULL`),
    foreignKey({
      name: "fk_entities_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

/** Bitemporal subject-predicate-object-context quintuplets grounded in a claim. */
export const entityRelationships = pgTable(
  "entity_relationships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectEntityId: uuid("subject_entity_id").notNull(),
    // Strict snake_case relation, e.g. 'works_at', 'moved_to'
    predicate: text("predicate").notNull(),
    // Exactly one of object_entity_id / object_literal is set
    objectEntityId: uuid("object_entity_id"),
    objectLiteral: text("object_literal"),
    context: text("context"),
    reason: text("reason"),
    sourceClaimId: uuid("source_claim_id").notNull(),
    confidence: real("confidence").notNull().default(1.0),

    validAt: timestamp("valid_at", { withTimezone: true }),
    invalidAt: timestamp("invalid_at", { withTimezone: true }),
    txCreatedAt: timestamp("tx_created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    txExpiredAt: timestamp("tx_expired_at", { withTimezone: true }),
  },
  (table) => [
    index("entity_rel_ws_subject_pred_idx").on(
      table.workspaceId,
      table.subjectEntityId,
      table.predicate,
    ),
    index("entity_rel_ws_object_idx").on(
      table.workspaceId,
      table.objectEntityId,
    ),
    index("entity_rel_source_claim_idx").on(table.sourceClaimId),
    index("entity_rel_scope_idx").on(table.orgId, table.workspaceId),
    foreignKey({
      name: "fk_entity_rel_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_entity_rel_subject",
      columns: [table.subjectEntityId, table.workspaceId],
      foreignColumns: [entities.id, entities.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_entity_rel_object",
      columns: [table.objectEntityId, table.workspaceId],
      foreignColumns: [entities.id, entities.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_entity_rel_source_claim",
      columns: [table.sourceClaimId, table.workspaceId],
      foreignColumns: [memoryClaims.id, memoryClaims.workspaceId],
    }).onDelete("cascade"),
    check(
      "entity_rel_object_xor_check",
      sql`(${table.objectEntityId} IS NOT NULL) <> (${table.objectLiteral} IS NOT NULL)`,
    ),
    check(
      "entity_rel_no_self_loop_check",
      sql`${table.subjectEntityId} IS DISTINCT FROM ${table.objectEntityId}`,
    ),
    check(
      "entity_rel_confidence_check",
      sql`${table.confidence} >= 0.0 AND ${table.confidence} <= 1.0`,
    ),
    check(
      "entity_rel_valid_interval_check",
      sql`${table.invalidAt} IS NULL OR ${table.validAt} IS NULL OR ${table.invalidAt} >= ${table.validAt}`,
    ),
    check(
      "entity_rel_tx_interval_check",
      sql`${table.txExpiredAt} IS NULL OR ${table.txExpiredAt} >= ${table.txCreatedAt}`,
    ),
  ],
);
