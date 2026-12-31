import { Hono } from "hono";
import { conflictController } from "../controllers/conflictController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { ListConflictsSchema } from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/",
  validate("query", ListConflictsSchema),
  workspaceAuthGuard("read"),
  (c) => conflictController.list(c),
);

export const conflictRoutes = router;
