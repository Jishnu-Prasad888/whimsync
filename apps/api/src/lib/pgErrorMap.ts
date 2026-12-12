export const PG_UNIQUE_VIOLATION = "23505";
export const PG_CHECK_VIOLATION = "23514";
export const PG_FOREIGN_KEY_VIOLATION = "23503";
export const PG_INVALID_TEXT_REPRESENTATION = "22P02";

/**
 * SQLSTATE of a Postgres error. Drizzle wraps driver errors in a
 * `DrizzleQueryError` whose `cause` carries the code.
 */
export function getPgErrorCode(err: unknown): string | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 3; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

export const pgErrorMap: Record<
  string,
  { status: number; code: string; message: string }
> = {
  [PG_UNIQUE_VIOLATION]: {
    status: 409,
    code: "CONFLICT",
    message: "Resource already exists.",
  },
  [PG_CHECK_VIOLATION]: {
    status: 400,
    code: "VALIDATION_ERROR",
    message: "Data constraint violated.",
  },
  [PG_FOREIGN_KEY_VIOLATION]: {
    status: 400,
    code: "VALIDATION_ERROR",
    message: "Invalid reference.",
  },
  // e.g. a malformed UUID reaching a uuid column
  [PG_INVALID_TEXT_REPRESENTATION]: {
    status: 400,
    code: "VALIDATION_ERROR",
    message: "Invalid identifier format.",
  },
};
