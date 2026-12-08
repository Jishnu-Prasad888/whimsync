import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { orgRoleEnum, workspaceRoleEnum } from "./enums";

// ==========================================
// 1. Auth & Multi-Tenancy
// ==========================================

export const orgs = pgTable("orgs", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const orgMemberships = pgTable(
  "org_memberships",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: orgRoleEnum("role").notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "org_memberships_pkey",
      columns: [table.orgId, table.userId],
    }),
    index("org_memberships_user_id_idx").on(table.userId),
    // Exactly one owner per org
    uniqueIndex("org_memberships_single_owner_idx")
      .on(table.orgId)
      .where(sql`${table.role} = 'owner'`),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    // API-safe identifier unique within the org (e.g. 'default', 'engineering')
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("workspaces_org_id_slug_key").on(table.orgId, table.slug),
    // Target of (workspace_id, org_id) composite FKs: children can never
    // reference a workspace that belongs to a different org.
    unique("workspaces_id_org_id_key").on(table.id, table.orgId),
    uniqueIndex("workspaces_single_default_idx")
      .on(table.orgId)
      .where(sql`${table.isDefault} = true`),
  ],
);

export const workspacePermissions = pgTable(
  "workspace_permissions",
  {
    workspaceId: uuid("workspace_id").notNull(),
    orgId: uuid("org_id").notNull(),
    userId: text("user_id").notNull(),
    role: workspaceRoleEnum("role").notNull().default("viewer"),
    grantedBy: text("granted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "workspace_permissions_pkey",
      columns: [table.workspaceId, table.userId],
    }),
    index("workspace_permissions_org_user_idx").on(table.orgId, table.userId),
    index("workspace_permissions_user_id_idx").on(table.userId),
    index("workspace_permissions_granted_by_idx").on(table.grantedBy),
    foreignKey({
      name: "fk_workspace_perms_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    // Permissions can only be granted to members of the workspace's own org,
    // and removing the membership removes the grants.
    foreignKey({
      name: "fk_workspace_perms_member",
      columns: [table.orgId, table.userId],
      foreignColumns: [orgMemberships.orgId, orgMemberships.userId],
    }).onDelete("cascade"),
  ],
);
