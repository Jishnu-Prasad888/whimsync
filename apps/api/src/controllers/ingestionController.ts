import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { IdParamSchema } from "../schemas/read";
import { ingestionService } from "../services/ingestionService";
import type { ValidatedContext } from "../types";

export class IngestionController {
  /** Progress and outcome of an ingestion (`GET /v1/ingestions/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await ingestionService.getById(requireScope(c), id);
    return successResponse(c, "Ingestion retrieved", data);
  }
}

export const ingestionController = new IngestionController();
