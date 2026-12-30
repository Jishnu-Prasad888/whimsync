import { z } from "zod";
import { StorableJsonObjectSchema, storableString } from "./text";
import { WorkspaceSlugSchema } from "./workspace";

export const SearchSchema = z.object({
  query: storableString(2000),
  // Required, unlike for ingestion: a search never falls back to the default
  // workspace unnoticed
  workspace: WorkspaceSlugSchema,
  sourceIds: z
    .array(z.uuid())
    .min(1)
    .max(50)
    .transform((ids) => [...new Set(ids)])
    .optional(),
  limit: z.number().int().min(1).max(50).default(10),
  // Strict, so a misspelled filter is an error and not an unfiltered search
  filters: z
    .strictObject({ metadata: StorableJsonObjectSchema.optional() })
    .optional(),
});
