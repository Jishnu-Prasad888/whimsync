import { schema } from "@whimsync/db";
import { z } from "zod";
import { CursorParamSchema } from "../lib/cursor";
import { StorableJsonObjectSchema, storableString } from "./text";
import { WorkspaceSlugSchema } from "./workspace";

export const IdParamSchema = z.object({ id: z.uuid() });

/**
 * Reads require `workspace`, as search does, so they never fall back to the
 * default workspace unnoticed. Validate it before `workspaceAuthGuard`.
 */
export const WorkspaceQuerySchema = z.object({
  workspace: WorkspaceSlugSchema,
});

/** A JSON object sent as a query parameter. */
const JsonObjectParamSchema = z.string().transform((raw, ctx) => {
  try {
    return StorableJsonObjectSchema.parse(JSON.parse(raw));
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "Must be a JSON object without NUL characters",
    });
    return z.NEVER;
  }
});

const PageFields = {
  workspace: WorkspaceSlugSchema,
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().min(1).max(100))
    .default(20),
  cursor: CursorParamSchema.optional(),
};

// Strict, so a misspelled filter is an error and not an unfiltered list
export const ListMemoriesSchema = z.strictObject({
  ...PageFields,
  status: z
    .enum(["active", "superseded", "retracted", "expired"])
    .default("active"),
  kind: z.enum(schema.claimKindEnum.enumValues).optional(),
  sourceId: z.uuid().optional(),
  metadata: JsonObjectParamSchema.optional(),
});

export const ListSourcesSchema = z.strictObject({
  ...PageFields,
  customId: storableString(255).optional(),
  taskType: z.enum(schema.taskTypeEnum.enumValues).optional(),
  metadata: JsonObjectParamSchema.optional(),
});
