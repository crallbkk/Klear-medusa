import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { pendingCards } from "../../../modules/lms/print-queue";
import { answerPrintFailure, authorizePrintAgent } from "../http";

/**
 * GET /lab-print/pending
 *
 * Up to 20 job cards for the print agent, oldest first:
 *
 *   { cards: [ { print_id, card } ] }
 *
 * Each card is built now from the job's current packet (LMS spec 3.2) and
 * carries the prescription, never the customer. Before any content leaves,
 * the print is recorded on the job as PACKET_PRINTED by the print agent,
 * once per card (key `print:<print_id>`). The call also voids stale cards
 * and queues new ones (spec 4.5.4). Takes no parameters.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!authorizePrintAgent(req, res)) return;
  if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0) {
    res.status(400).json({ error: "this route takes no parameters" });
    return;
  }
  try {
    res.json({ cards: await pendingCards(req.scope, new Date()) });
  } catch (err) {
    answerPrintFailure(res, "lab-print/pending", err);
  }
}
