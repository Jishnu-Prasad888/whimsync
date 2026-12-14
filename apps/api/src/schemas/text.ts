import { z } from "zod";

const NUL = "\0";
const NUL_MESSAGE = "Must not contain NUL characters";

/** Postgres can store NUL in neither `text` nor `jsonb`. */
export const hasNoNul = (value: string) => !value.includes(NUL);

/** Non-empty trimmed string, safe to store in a `text` column. */
export const storableString = (maxLength: number) =>
  z.string().trim().min(1).max(maxLength).refine(hasNoNul, NUL_MESSAGE);

function jsonHasNoNul(value: unknown): boolean {
  if (typeof value === "string") return hasNoNul(value);
  if (Array.isArray(value)) return value.every(jsonHasNoNul);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(
      ([key, nested]) => hasNoNul(key) && jsonHasNoNul(nested),
    );
  }
  return true;
}

/** JSON object safe to store in a `jsonb` column. */
export const StorableJsonObjectSchema = z
  .record(z.string(), z.unknown())
  .refine(jsonHasNoNul, NUL_MESSAGE);

export { NUL_MESSAGE };
