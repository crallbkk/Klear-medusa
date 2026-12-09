import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { authorizeOpsFeed } from "../auth";
import { answerFeedFailure } from "../feed-http";
import { labAlerts } from "../../../modules/lms/readiness-read";

/**
 * GET /ops-feed/lab-alerts
 *
 * The lab's open alerts for Klear Operations (spec PHASE-1-SPEC.md
 * 2.3.5.5): jobs held because Klear does not stock a lens they need, or
 * because their frame has no edger trace slot.
 *
 *   { alerts: [ { order_id, lab_job_id, kind, since } ] }
 *
 * `kind` is `lens_not_stocked` or `frame_not_traced`; `since` is when the
 * system held the job for it (UTC). Unlike the other feeds there is no
 * cursor: each call returns the full current list, and an alert closes by
 * dropping out of it. Never a prescription, a lens SKU or a frame.
 * Takes no parameters.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  if (!authorizeOpsFeed(req, res)) return;
  if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0) {
    res.status(400).json({ error: "this feed takes no parameters" });
    return;
  }
  try {
    res.json({ alerts: await labAlerts(req.scope) });
  } catch (err) {
    answerFeedFailure(res, "ops-feed/lab-alerts", err);
  }
}
