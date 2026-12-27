import type { MedusaContainer } from "@medusajs/framework/types";
import { LMS_MODULE, QUEUE_LIMIT, type CardFlags, type LabJobQueueRow } from "../../../modules/lms/service";
import type LmsModuleService from "../../../modules/lms/service";
import { boardColumn, isOverdue } from "../../../modules/lms/board";
import { readinessOf } from "../../../modules/lms/readiness-read";
import { captureException } from "../../../lib/observability/sentry";
import { errorKind } from "../../../lib/observability/error-kind";

export type BoardJob = LabJobQueueRow & Partial<CardFlags> & { column: string; overdue: boolean };

/**
 * Every job the lab still has work on, each with the board column it sits
 * in: read once, the same way, for the board and for each station's queue,
 * so a job is never in a station's list and in an exception column.
 *
 * `where` names the route in logs. A helper read that fails is reported by
 * kind only and leaves the list up without what it would have added.
 */
export async function readBoard(
  scope: MedusaContainer,
  now: Date,
  where: string,
): Promise<{ jobs: BoardJob[]; truncated: boolean }> {
  const lms = scope.resolve(LMS_MODULE) as LmsModuleService;
  const report = (what: string, err: unknown): void => {
    console.error(`[${where}] ${what}: ${errorKind(err)}`);
    captureException(new Error(`${where} ${what}: ${errorKind(err)}`), { tags: { route: where } });
  };
  // Cancelled jobs stay on the board while a printed card is not yet
  // confirmed shredded (spec 3.3).
  // A failed read leaves them off the board for now, and never takes the
  // board down.
  let toShred: string[] = [];
  try {
    toShred = await lms.cancelledJobsWithCardToShred();
  } catch (err) {
    report("cancelled cards not read", err);
  }
  const all = await lms.listQueue(toShred);
  const listed = all.slice(0, QUEUE_LIMIT);
  // Whether each job at `ready` has a stocked lens and a traced frame
  // (spec 2.4, 2.5.2.2): yes or no only, never the SKU.
  // If the product read fails, the board still shows: jobs at `ready`
  // stay in "Ready" for now, and the failure is reported by kind only.
  let ready: Awaited<ReturnType<typeof readinessOf>> = new Map();
  try {
    ready = await readinessOf(scope, listed);
  } catch (err) {
    report("readiness failed", err);
  }
  // Card flags (spec 3.3, 4.7). Like readiness, a failed read leaves the
  // board up without them.
  let cards = new Map<string, CardFlags>();
  try {
    cards = await lms.cardFlagsOf(listed.map((j) => j.id), now);
  } catch (err) {
    report("card flags failed", err);
  }
  const jobs = listed.map((job) => {
    // A cancelled or delivered job is listed only for a card to shred: if
    // its flags could not be read, it still shows there.
    const fallback = toShred.includes(job.id) && !cards.has(job.id) ? { card_shred: true } : {};
    const row = { ...job, ...(ready.get(job.id) ?? {}), ...fallback, ...(cards.get(job.id) ?? {}) };
    const { lens_not_stocked: _l, frame_traced: _f, ...shown } = row as typeof row & {
      lens_not_stocked?: boolean;
      frame_traced?: boolean;
    };
    return { ...shown, column: boardColumn(row), overdue: isOverdue(row, now) } as BoardJob;
  });
  return { jobs, truncated: all.length > QUEUE_LIMIT };
}
