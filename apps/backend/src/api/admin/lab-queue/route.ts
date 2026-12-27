import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE } from "../../../modules/lms/service";
import type LmsModuleService from "../../../modules/lms/service";
import { jobFor } from "../lab-jobs/production-http";
import { NEEDS_OPS_COLUMNS, OVERDUE_AFTER_HOURS, OVERDUE_WAITING_HOURS } from "../../../modules/lms/board";
import { printerState } from "../../../modules/lms/print-queue";
import { readBoard } from "./read-board";

/**
 * GET /admin/lab-queue: every job the lab still has work on, for the queue
 * board, the longest-waiting first. Jobs that are delivered or cancelled
 * are not on the board unless a cut-or-uncut question is still open on
 * them. A job that has not reached production because its packet failed or
 * its prescription has not arrived is on it, so that it is seen.
 *
 * Each job carries the `column` it belongs in and whether it is `overdue`;
 * the board holds no rules of its own. Never includes a packet.
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const now = new Date();
  const { jobs, truncated } = await readBoard(req.scope, now, "admin/lab-queue");
  const printer = await printerState(req.scope.resolve(LMS_MODULE) as LmsModuleService, now);
  // Counted before a lab account's view is cut down.
  const counts: Record<string, number> = {};
  for (const job of jobs) counts[job.column] = (counts[job.column] ?? 0) + 1;
  res.json({
    jobs: jobs.map((job) => jobFor(req, job)),
    counts,
    overdue: jobs.filter((j) => j.overdue).length,
    needs_ops: jobs.filter((j) => NEEDS_OPS_COLUMNS.has(j.column)).length,
    overdue_after_hours: { ...OVERDUE_AFTER_HOURS, ...OVERDUE_WAITING_HOURS },
    truncated,
    printer,
  });
}
