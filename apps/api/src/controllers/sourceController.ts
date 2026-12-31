import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { IdParamSchema, ListSourcesSchema } from "../schemas/read";
import { sourceService } from "../services/sourceService";
import type { ValidatedContext } from "../types";

export class SourceController {
  /** Lists sources, last updated first (`GET /v1/sources`). */
  async list(c: ValidatedContext<"query", typeof ListSourcesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await sourceService.list(requireScope(c), query);
    return successResponse(c, "Sources retrieved", data);
  }

  /** Returns one source with its summary (`GET /v1/sources/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await sourceService.getById(requireScope(c), id);
    return successResponse(c, "Source retrieved", data);
  }

  /** Deletes a source and all it holds (`DELETE /v1/sources/:id`). */
  async delete(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    await sourceService.delete(requireScope(c), id);
    return successResponse(c, "Source deleted", { id });
  }
}

export const sourceController = new SourceController();
