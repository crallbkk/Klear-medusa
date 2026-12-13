import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE } from "../../../../modules/lms/service";
import type LmsModuleService from "../../../../modules/lms/service";
import { answerPrintFailure, authorizePrintAgent } from "../../http";

/**
 * POST /lab-print/:id/done: the agent printed this card. Marks the card
 * only; the print was recorded when it was fetched. Idempotent.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!authorizePrintAgent(req, res)) return;
  try {
    const lms = req.scope.resolve(LMS_MODULE) as LmsModuleService;
    if (!(await lms.markCardDone(req.params.id))) {
      res.status(404).json({ error: "no card with that id was sent" });
      return;
    }
    res.json({ print_id: req.params.id, done: true });
  } catch (err) {
    answerPrintFailure(res, "lab-print/done", err);
  }
}
