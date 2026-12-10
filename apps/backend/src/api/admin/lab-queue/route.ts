import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE, QUEUE_LIMIT } from "../../../modules/lms/service";
import type LmsModuleService from "../../../modules/lms/service";
import { jobFor } from "../lab-jobs/production-http";
import {
  NEEDS_OPS_COLUMNS,
  OVERDUE_AFTER_HOURS,
  OVERDUE_WAITING_HOURS,
  boardColumn,
  isOverdue,
} from "../../../modules/lms/board";
import { readinessOf } from "../../../modules/lms/readiness-read";
import { captureException } from "../../../lib/observability/sentry";
import { errorKind } from "../lab-jobs/production-http";
import { printerState } from "../../../modules/lms/print-queue";
import type { CardFlags } from "../../../modules/lms/service";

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
  const lms = req.scope.resolve(LMS_MODULE) as LmsModuleService;
  const now = new Date();
  // Cancelled jobs stay on the board while a printed card is not yet
  // confirmed shredded (spec 3.3).
  // A failed read leaves them off the board for now, and never takes the
  // board down.
  let toShred: string[] = [];
  try {
    toShred = await lms.cancelledJobsWithCardToShred();
  } catch (err) {
    console.error(`[admin/lab-queue] cancelled cards not read: ${errorKind(err)}`);
    captureException(new Error(`admin/lab-queue cancelled cards not read: ${errorKind(err)}`), { tags: { route: "admin/lab-queue" } });
  }
  const all = await lms.listQueue(toShred);
  const listed = all.slice(0, QUEUE_LIMIT);
  // Whether each job at `ready` has a stocked lens and a traced frame
  // (spec 2.4, 2.5.2.2): yes or no only, never the SKU.
  // If the product read fails, the board still shows: jobs at `ready`
  // stay in "Ready" for now, and the failure is reported by kind only.
  let ready: Awaited<ReturnType<typeof readinessOf>> = new Map();
  try {
    ready = await readinessOf(req.scope, listed);
  } catch (err) {
    console.error(`[admin/lab-queue] readiness failed: ${errorKind(err)}`);
    captureException(new Error(`admin/lab-queue readiness failed: ${errorKind(err)}`), { tags: { route: "admin/lab-queue" } });
  }
  // Card flags (spec 3.3, 4.7). Like readiness, a failed read leaves the
  // board up without them.
  let cards = new Map<string, CardFlags>();
  try {
    cards = await lms.cardFlagsOf(listed.map((j) => j.id), now);
  } catch (err) {
    console.error(`[admin/lab-queue] card flags failed: ${errorKind(err)}`);
    captureException(new Error(`admin/lab-queue card flags failed: ${errorKind(err)}`), { tags: { route: "admin/lab-queue" } });
  }
  const printer = await printerState(lms, now);
  const jobs = listed.map((job) => {
    // A cancelled or delivered job is listed only for a card to shred: if
    // its flags could not be read, it still shows there.
    const fallback = toShred.includes(job.id) && !cards.has(job.id) ? { card_shred: true } : {};
    const row = { ...job, ...(ready.get(job.id) ?? {}), ...fallback, ...(cards.get(job.id) ?? {}) };
    const { lens_not_stocked: _l, frame_traced: _f, ...shown } = row;
    return { ...shown, column: boardColumn(row), overdue: isOverdue(row, now) };
  });
  // Counted before a lab account's view is cut down.
  const shown = jobs.map((job) => jobFor(req, job));
  const counts: Record<string, number> = {};
  for (const job of jobs) counts[job.column] = (counts[job.column] ?? 0) + 1;
  res.json({
    jobs: shown,
    counts,
    overdue: jobs.filter((j) => j.overdue).length,
    needs_ops: jobs.filter((j) => NEEDS_OPS_COLUMNS.has(j.column)).length,
    overdue_after_hours: { ...OVERDUE_AFTER_HOURS, ...OVERDUE_WAITING_HOURS },
    truncated: all.length > QUEUE_LIMIT,
    printer,
  });
}
