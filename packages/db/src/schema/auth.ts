import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

// ==========================================
// Users (provider-agnostic identity)
// ==========================================

export const users = pgTable(
  "users",
  {
    // External auth user ID (Clerk ID in hosted mode; local/OIDC ID self-hosted)
    id: text("id").primaryKey(),
    // Stored lowercase; uniqueness is enforced case-insensitively below
    email: text("email").notNull(),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("users_email_lower_key").on(sql`lower(${table.email})`),
  ],
);
