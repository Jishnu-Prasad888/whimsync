import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { ListConflictsSchema } from "../schemas/read";
import { conflictService } from "../services/conflictService";
import type { ValidatedContext } from "../types";

export class ConflictController {
  /** Lists memories that disagree, newest first (`GET /v1/conflicts`). */
  async list(c: ValidatedContext<"query", typeof ListConflictsSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await conflictService.list(requireScope(c), query);
    return successResponse(c, "Conflicts retrieved", data);
  }
}

export const conflictController = new ConflictController();
