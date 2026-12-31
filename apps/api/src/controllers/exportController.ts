import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { CreateExportSchema } from "../schemas/export";
import { exportService } from "../services/exportService";
import type { ValidatedContext } from "../types";

export class ExportController {
  /** Starts an export of the workspace's memories (`POST /v1/exports`). */
  async create(c: ValidatedContext<"json", typeof CreateExportSchema>) {
    const { includeInactive } = c.req.valid("json");
    const data = await exportService.create(requireScope(c), includeInactive);
    return successResponse(c, "Export started", data, 202);
  }
}

export const exportController = new ExportController();
