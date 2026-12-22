import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, schema } from "@whimsync/db";
import { eq } from "drizzle-orm";
import { orgService } from "../services/orgService";
import { userService } from "../services/userService";
import { cleanupStaleTestRows, cleanupUsersAndOrgs } from "./testUtils";

const testClerkId = `clerk-test-user-${crypto.randomUUID()}`;
const testMemberClerkId = `clerk-member-user-${crypto.randomUUID()}`;

async function captureRejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

describe("UserService & OrgService Domain Integration Tests", () => {
  beforeAll(async () => {
    await cleanupStaleTestRows();
    await cleanupUsersAndOrgs([testClerkId, testMemberClerkId]);
  });

  afterAll(async () => {
    await cleanupUsersAndOrgs([testClerkId, testMemberClerkId]);
  });

  test("findOrProvisionUser should auto-provision brand-new user, personal org, owner membership, and default workspace", async () => {
    const user = await userService.findOrProvisionUser({
      id: testClerkId,
      name: "Domain Test User",
      email: `Domain-${testClerkId}@WhimSync.test`,
      image: "https://avatar.test/1.png",
    });

    expect(user.id).toBe(testClerkId);
    expect(user.name).toBe("Domain Test User");
    expect(user.email).toBe(
      `domain-${testClerkId}@whimsync.test`.toLowerCase(),
    );
    expect(user.avatarUrl).toBe("https://avatar.test/1.png");

    const orgs = await orgService.getUserOrgs(testClerkId);
    expect(orgs.length).toBeGreaterThanOrEqual(1);
    expect(orgs[0].name).toBe("Domain Test User's Org");
    expect(orgs[0].role).toBe("owner");

    // Default workspace and the owner's admin grant
    const workspace = await orgService.resolveWorkspace(orgs[0].id);
    expect(workspace?.slug).toBe("default");
    expect(workspace?.isDefault).toBe(true);

    const grants = await db
      .select()
      .from(schema.workspacePermissions)
      .where(eq(schema.workspacePermissions.userId, testClerkId));
    expect(grants.length).toBe(1);
    expect(grants[0].role).toBe("admin");
  });

  test("findOrProvisionUser should opportunistically sync profile fields if changed", async () => {
    const updated = await userService.findOrProvisionUser({
      id: testClerkId,
      name: "Updated Domain Name",
      email: `domain-${testClerkId}@whimsync.test`,
      image: "https://avatar.test/new.png",
    });

    expect(updated.name).toBe("Updated Domain Name");
    expect(updated.avatarUrl).toBe("https://avatar.test/new.png");
  });

  test("verifyOrgMembership should strictly require orgId and query membership directly at DB level without fallbacks", async () => {
    const orgs = await orgService.getUserOrgs(testClerkId);
    const personalOrgId = orgs[0].id;

    // Without orgId, must strictly return null
    const fallbackMembership =
      await orgService.verifyOrgMembership(testClerkId);
    expect(fallbackMembership).toBeNull();

    // Explicit valid orgId
    const explicitMembership = await orgService.verifyOrgMembership(
      testClerkId,
      personalOrgId,
    );
    expect(explicitMembership?.orgId).toBe(personalOrgId);
    expect(explicitMembership?.role).toBe("owner");

    // Explicit invalid orgId (not a member)
    const invalidMembership = await orgService.verifyOrgMembership(
      testClerkId,
      crypto.randomUUID(),
    );
    expect(invalidMembership).toBeNull();
  });

  test("resolveWorkspace should find workspaces by slug within the org only", async () => {
    const orgs = await orgService.getUserOrgs(testClerkId);
    const orgId = orgs[0].id;

    expect((await orgService.resolveWorkspace(orgId, "default"))?.slug).toBe(
      "default",
    );
    expect(await orgService.resolveWorkspace(orgId, "missing")).toBeNull();
    expect(
      await orgService.resolveWorkspace(crypto.randomUUID(), "default"),
    ).toBeNull();
  });

  test("hasWorkspacePermission should allow owner bypass and enforce workspace roles for members", async () => {
    const orgs = await orgService.getUserOrgs(testClerkId);
    const orgId = orgs[0].id;
    const workspace = await orgService.resolveWorkspace(orgId);
    if (!workspace) throw new Error("default workspace missing");

    // Owner should bypass
    expect(
      await orgService.hasWorkspacePermission(
        workspace.id,
        testClerkId,
        "owner",
        "write",
      ),
    ).toBe(true);

    // Provision member
    await userService.findOrProvisionUser({
      id: testMemberClerkId,
      name: "Member User",
      email: `member-${testMemberClerkId}@whimsync.test`,
    });

    // A grant to a non-member is rejected by the composite FK to org_memberships
    expect(
      await captureRejection(() =>
        db.insert(schema.workspacePermissions).values({
          workspaceId: workspace.id,
          orgId,
          userId: testMemberClerkId,
          role: "viewer",
        }),
      ),
    ).toBeInstanceOf(Error);

    await db.insert(schema.orgMemberships).values({
      orgId,
      userId: testMemberClerkId,
      role: "member",
    });

    // Members without a grant are denied
    expect(
      await orgService.hasWorkspacePermission(
        workspace.id,
        testMemberClerkId,
        "member",
        "read",
      ),
    ).toBe(false);

    await db.insert(schema.workspacePermissions).values({
      workspaceId: workspace.id,
      orgId,
      userId: testMemberClerkId,
      role: "viewer",
      grantedBy: testClerkId,
    });

    expect(
      await orgService.hasWorkspacePermission(
        workspace.id,
        testMemberClerkId,
        "member",
        "read",
      ),
    ).toBe(true);
    expect(
      await orgService.hasWorkspacePermission(
        workspace.id,
        testMemberClerkId,
        "member",
        "write",
      ),
    ).toBe(false);
  });

  test("org_memberships should allow only one owner per org", async () => {
    const orgs = await orgService.getUserOrgs(testClerkId);
    expect(
      await captureRejection(() =>
        db
          .update(schema.orgMemberships)
          .set({ role: "owner" })
          .where(eq(schema.orgMemberships.userId, testMemberClerkId)),
      ),
    ).toBeInstanceOf(Error);
    expect(orgs[0].role).toBe("owner");
  });
});
