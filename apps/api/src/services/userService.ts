import { db, schema } from "@whimsync/db";
import { eq } from "drizzle-orm";

import { ConflictError } from "../lib/errors";
import type { ClerkUserIdentity, User } from "../types";
import { tenantService } from "./tenantService";

/** Emails are stored lowercase; uniqueness is enforced on lower(email). */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export class UserService {
  /**
   * Atomic opportunistic synchronization and provisioning (`findOrProvisionUser`).
   * Guaranteed invariant: Every authenticated user in WhimSync exists in `users`
   * and owns a personal `org` with a default workspace.
   */
  async findOrProvisionUser(clerkUser: ClerkUserIdentity): Promise<User> {
    if (!clerkUser.id) {
      throw new Error("Missing Clerk user ID");
    }

    const email =
      clerkUser.email !== undefined
        ? normalizeEmail(clerkUser.email)
        : undefined;

    // Fast primary key lookup
    const [existing] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, clerkUser.id))
      .limit(1);

    if (existing) {
      // Opportunistic sync if profile fields have changed
      const needsUpdate =
        (email !== undefined && email !== existing.email) ||
        (clerkUser.name !== undefined && clerkUser.name !== existing.name) ||
        (clerkUser.image !== undefined &&
          clerkUser.image !== existing.avatarUrl);

      if (needsUpdate) {
        const [updated] = await db
          .update(schema.users)
          .set({
            ...(email !== undefined ? { email } : {}),
            ...(clerkUser.name !== undefined ? { name: clerkUser.name } : {}),
            ...(clerkUser.image !== undefined
              ? { avatarUrl: clerkUser.image }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.users.id, clerkUser.id))
          .returning();
        return updated || existing;
      }

      return existing;
    }

    // Brand new user: user, org and workspace are created in one transaction
    return await db.transaction(async (tx) => {
      const [newUser] = await tx
        .insert(schema.users)
        .values({
          id: clerkUser.id,
          email: email || `${clerkUser.id.toLowerCase()}@clerk.local`,
          name: clerkUser.name || "WhimSync User",
          avatarUrl: clerkUser.image || null,
        })
        // No target: a parallel insert of the same user can conflict on the
        // email index before the primary key
        .onConflictDoNothing()
        .returning();

      // Either a parallel request provisioned this user first (the insert waited
      // for it to commit, so its row is visible here) or the email is taken.
      if (!newUser) {
        const [provisioned] = await tx
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, clerkUser.id))
          .limit(1);
        if (!provisioned) {
          throw new ConflictError("Email already belongs to another user");
        }
        return provisioned;
      }

      // Personal org, owner membership and default workspace
      const orgName = clerkUser.name ? `${clerkUser.name}'s Org` : "My Org";
      await tenantService.provisionOrg(tx, newUser.id, orgName);

      return newUser;
    });
  }

  /**
   * Retrieves a user by their Clerk ID.
   */
  async getUserById(id: string): Promise<User | null> {
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .limit(1);
    return user || null;
  }
}

export const userService = new UserService();
