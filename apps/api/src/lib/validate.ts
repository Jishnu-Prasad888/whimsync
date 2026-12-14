import { zValidator } from "@hono/zod-validator";
import type { Context, ValidationTargets } from "hono";
import type { ZodSchema } from "zod";
import { errorResponse } from "./apiResponse";

/** The request's `Content-Type`, lowercased and without parameters. */
export const getMimeType = (c: Context) =>
  (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();

/**
 * Standardized Zod schema validation middleware (`validate("json", schema)`).
 * Automatically intercepts Zod errors and formats them into our API error envelope.
 * JSON bodies must be sent as `application/json`.
 */
export const validate = <
  Target extends keyof ValidationTargets,
  Schema extends ZodSchema,
>(
  target: Target,
  schema: Schema,
) =>
  zValidator(target, schema, (result, c) => {
    // Hono also parses `application/*+json`, but the workspace guard does not
    // read it, so accepting it would write to the default workspace.
    if (target === "json" && getMimeType(c) !== "application/json") {
      return errorResponse(
        c,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
      );
    }
    if (!result.success) {
      return errorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Validation failed",
        result.error.issues.map((e) => ({ path: e.path, message: e.message })),
      );
    }
  });
