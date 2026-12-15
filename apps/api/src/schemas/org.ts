import { z } from "zod";
import { storableString } from "./text";

export const CreateOrgSchema = z.object({
  name: storableString(255),
});

export const OrgSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  createdAt: z.union([z.string(), z.date()]),
  joinedAt: z.union([z.string(), z.date()]),
});

export type CreateOrgInput = z.infer<typeof CreateOrgSchema>;
export type OrgSummary = z.infer<typeof OrgSummarySchema>;
