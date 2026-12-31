import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_JSON_BODY_BYTES } from "../config/constants";
import { webhookController } from "../controllers/webhookController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { CreateWebhookSchema } from "../schemas/webhook";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.post(
  "/",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("json", CreateWebhookSchema),
  workspaceAuthGuard("admin", { bodyOnly: true }),
  (c) => webhookController.create(c),
);

export const webhookRoutes = router;
