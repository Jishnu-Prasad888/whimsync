import { z } from "zod";
import { SearchSchema } from "./search";
import { storableString } from "./text";

export const VerifySchema = z.strictObject({
  statement: storableString(2000),
  ...SearchSchema.pick({ workspace: true, sourceIds: true }).shape,
});
