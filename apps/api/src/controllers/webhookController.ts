import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { WorkspaceQuerySchema } from "../schemas/read";
import type { CreateWebhookSchema } from "../schemas/webhook";
import { webhookService } from "../services/webhookService";
import type { ValidatedContext } from "../types";

export class WebhookController {
  /** Registers a URL to notify (`POST /v1/webhooks`). */
  async create(c: ValidatedContext<"json", typeof CreateWebhookSchema>) {
    const { url, events } = c.req.valid("json");
    const data = await webhookService.create(requireScope(c), { url, events });
    return successResponse(c, "Webhook created", data, 201);
  }

  /** Lists the workspace's webhooks (`GET /v1/webhooks`). */
  async list(c: ValidatedContext<"query", typeof WorkspaceQuerySchema>) {
    const webhooks = await webhookService.list(requireScope(c));
    return successResponse(c, "Webhooks retrieved", { webhooks });
  }
}

export const webhookController = new WebhookController();
