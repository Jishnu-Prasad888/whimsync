import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { ListEntitiesSchema } from "../schemas/read";
import { entityService } from "../services/entityService";
import type { ValidatedContext } from "../types";

export class EntityController {
  /** Lists people, projects, tools and so on (`GET /v1/entities`). */
  async list(c: ValidatedContext<"query", typeof ListEntitiesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await entityService.list(requireScope(c), query);
    return successResponse(c, "Entities retrieved", data);
  }
}

export const entityController = new EntityController();
