import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE } from "../../../../modules/lms/service";
import type LmsModuleService from "../../../../modules/lms/service";
import { FAILURE_CODES } from "../../../../modules/lms/card";
import { answerPrintFailure, authorizePrintAgent } from "../../http";

/**
 * POST /lab-print/:id/failed `{ code }`: this card did not print. `code` is
 * one of `paper_out`, `offline`, `other`; never free text (spec 4.3.3). The
 * card is offered again, up to 5 times in all.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!authorizePrintAgent(req, res)) return;
  const code = (req.body as { code?: unknown } | undefined)?.code;
  if (typeof code !== "string" || !(FAILURE_CODES as readonly string[]).includes(code)) {
    res.status(400).json({ error: `code must be one of ${FAILURE_CODES.join(", ")}` });
    return;
  }
  try {
    const lms = req.scope.resolve(LMS_MODULE) as LmsModuleService;
    if (!(await lms.markCardFailed(req.params.id, code))) {
      res.status(404).json({ error: "no card with that id is waiting on the printer" });
      return;
    }
    res.json({ print_id: req.params.id, failed: true });
  } catch (err) {
    answerPrintFailure(res, "lab-print/failed", err);
  }
}
