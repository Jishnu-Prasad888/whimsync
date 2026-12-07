import { db, schema } from "@whimsync/db";
import { inArray, like, or } from "drizzle-orm";

/**
 * Deletes the orgs the given users belong to (cascading to memberships,
 * workspaces, permissions, sources, ingestions, chunks and claims) and then
 * the users themselves.
 */
export async function cleanupUsersAndOrgs(userIds: string[]) {
  if (userIds.length === 0) return;

  const memberships = await db
    .select({ orgId: schema.orgMemberships.orgId })
    .from(schema.orgMemberships)
    .where(inArray(schema.orgMemberships.userId, userIds));

  const orgIds = Array.from(new Set(memberships.map((m) => m.orgId)));

  if (orgIds.length > 0) {
    await db.delete(schema.orgs).where(inArray(schema.orgs.id, orgIds));
  }

  await db.delete(schema.users).where(inArray(schema.users.id, userIds));
}

/**
 * Cleans up any orphaned test users/orgs from prior test runs matching common test ID prefixes.
 */
export async function cleanupStaleTestRows() {
  const staleUsers = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      or(
        like(schema.users.id, "route-test-user-%"),
        like(schema.users.id, "clerk-test-user-%"),
        like(schema.users.id, "clerk-member-user-%"),
        like(schema.users.id, "memory-test-user-%"),
        like(schema.users.id, "memory-member-user-%"),
      ),
    );
  const staleIds = staleUsers.map((u) => u.id);
  if (staleIds.length > 0) {
    await cleanupUsersAndOrgs(staleIds);
  }
}
