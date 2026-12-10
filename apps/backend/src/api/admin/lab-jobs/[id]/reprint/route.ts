import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE } from "../../../../../modules/lms/service";
import type LmsModuleService from "../../../../../modules/lms/service";
import { packetProblem } from "../../../../../modules/lms/board";
import { REPRINT_REASONS } from "../../../../../modules/lms/card";
import { queueCardFor } from "../../../../../modules/lms/print-queue";
import { actorOf, sendProductionError } from "../../production-http";

/** Stages at which a lost or damaged card can be printed again (spec 3.1.6.3). */
const REPRINT_STAGES = new Set([
  "ready",
  "printed",
  "lens_issued",
  "sent_to_lab",
  "received_from_lab",
  "edged",
  "mounted",
  "qc_failed",
  "qc_passed",
]);

/**
 * POST /admin/lab-jobs/[id]/reprint `{ reason }`: queue a new card for a
 * lost or damaged one (spec 4.8). `reason` is `lost` or `damaged`; never
 * free text. The card goes through the print agent like any other and is
 * recorded as printed when it is fetched. Answers `{ queued }`: false when
 * a reprint for this job is already waiting.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const actor = actorOf(req, res);
  if (!actor) return;
  const reason = (req.body as { reason?: unknown } | undefined)?.reason;
  if (typeof reason !== "string" || !(REPRINT_REASONS as readonly string[]).includes(reason)) {
    res.status(400).json({ type: "invalid_data", message: `reason must be one of ${REPRINT_REASONS.join(", ")}` });
    return;
  }
  const id = req.params.id;
  try {
    const lms = req.scope.resolve(LMS_MODULE) as LmsModuleService;
    const [job] = (await lms.listLabJobs({ id }, { select: ["id", "stage", "status", "rx_redacted_at"], take: 1 })) as unknown as Array<{
      id: string;
      stage: string | null;
      status: string;
      rx_redacted_at: Date | null;
    }>;
    if (!job) {
      res.status(404).json({ type: "not_found", message: "no such lab job" });
      return;
    }
    if (!job.stage || !REPRINT_STAGES.has(job.stage)) {
      res.status(409).json({ type: "not_allowed", message: "a card can be reprinted only from ready to QC" });
      return;
    }
    const problem = packetProblem(job);
    if (problem) {
      res.status(409).json({ type: "not_allowed", message: problem });
      return;
    }
    const card = await queueCardFor(req.scope, id, "reprint", reason);
    res.json({ queued: card !== null });
  } catch (err) {
    sendProductionError(res, err, "admin/lab-jobs/reprint", id);
  }
}
