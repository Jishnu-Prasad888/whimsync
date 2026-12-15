import type { ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { errorResponse } from "../lib/apiResponse";
import { AppError } from "../lib/errors";
import { getPgErrorCode, pgErrorMap } from "../lib/pgErrorMap";
import type { AppVariables } from "../types";

/** Error codes for client errors raised by Hono itself (validator, body limit). */
const HTTP_EXCEPTION_CODES: Record<number, string> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  413: "PAYLOAD_TOO_LARGE",
};

/** Unknown routes (`app.notFound(notFoundHandler)`), in the standard envelope. */
export const notFoundHandler: NotFoundHandler<{ Variables: AppVariables }> = (
  c,
) => errorResponse(c, 404, "NOT_FOUND", "Route not found");

/**
 * Global Error Handler (`app.onError(errorHandler)`).
 * Intercepts Zod validation issues, Postgres driver errors, operational AppError
 * subclasses, and client errors thrown by Hono.
 */
export const errorHandler: ErrorHandler<{ Variables: AppVariables }> = (
  err,
  c,
) => {
  const requestId = c.get("requestId");

  if (err instanceof ZodError) {
    return errorResponse(
      c,
      400,
      "VALIDATION_ERROR",
      "Validation failed",
      err.issues.map((e) => ({ path: e.path, message: e.message })),
    );
  }

  // Handle Postgres driver errors (e.g. unique constraint, check violation, foreign key)
  const pgErrCode = getPgErrorCode(err);
  if (pgErrCode && pgErrorMap[pgErrCode]) {
    const { status, code, message } = pgErrorMap[pgErrCode];
    return errorResponse(c, status as ContentfulStatusCode, code, message);
  }

  if (err instanceof AppError) {
    if (!err.isOperational) {
      console.error("Non-operational error:", { err, requestId });
    }
    return errorResponse(
      c,
      err.status as ContentfulStatusCode,
      err.code,
      err.message,
      err.details,
    );
  }

  if (err instanceof HTTPException && err.status < 500) {
    return errorResponse(
      c,
      err.status as ContentfulStatusCode,
      HTTP_EXCEPTION_CODES[err.status] ?? "BAD_REQUEST",
      err.message || "Invalid request",
    );
  }

  console.error("Unhandled error:", { err, requestId });
  return errorResponse(
    c,
    500,
    "INTERNAL_ERROR",
    "An unexpected error occurred.",
  );
};
