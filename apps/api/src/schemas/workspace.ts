import { z } from "zod";

/** API identifier of a workspace, unique within its org. */
export const WorkspaceSlugSchema = z
  .string()
  .min(1, "Workspace slug cannot be empty")
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "Invalid workspace slug");

/** The `workspace` request field; omitted means the org's default workspace. */
export const WorkspaceSelectorSchema = z.object({
  workspace: WorkspaceSlugSchema.optional(),
});
