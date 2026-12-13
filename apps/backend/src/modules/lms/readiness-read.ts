// Reads what the readiness check needs (spec PHASE-1-SPEC.md 2.4, 2.5.2):
// the lens-stock answer from the LMS module and each frame product's
// edger trace slot through Query. Shared by `lab-readiness`, the queue
// board and the ops alert feed, so they all judge a job the same way.
// Kept out of `readiness.ts` so that file stays pure.

import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import type { MedusaContainer } from "@medusajs/framework/types";
import { LMS_MODULE } from "./service";
import type LmsModuleService from "./service";
import { edgerSlotCount, traceSlotOf, type Readiness } from "./readiness";
import { boardColumn } from "./board";

/** The edger trace slot of each product, or null for "no slot" (spec
 *  2.5.2.3). A product that no longer exists is absent from Query's answer
 *  and gets null. */
export async function traceSlotsOf(
  container: MedusaContainer,
  productIds: string[],
): Promise<Map<string, number | null>> {
  const frames = await framesOf(container, productIds);
  return new Map([...frames].map(([id, f]) => [id, f.slot]));
}

/** Each frame product's trace slot and its title (the frame's name on the
 *  job card, spec 3.2.4). Unknown products get no slot and no name. */
export async function framesOf(
  container: MedusaContainer,
  productIds: string[],
): Promise<Map<string, { slot: number | null; name: string | null }>> {
  const ids = [...new Set(productIds.filter((p) => typeof p === "string" && p !== ""))];
  const out = new Map<string, { slot: number | null; name: string | null }>(ids.map((id) => [id, { slot: null, name: null }]));
  if (ids.length === 0) return out;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const query: any = container.resolve(ContainerRegistrationKeys.QUERY);
  const { data } = await query.graph({
    entity: "product",
    fields: ["id", "title", "metadata"],
    filters: { id: ids },
  });
  const slots = edgerSlotCount();
  for (const p of (data ?? []) as Array<{ id: string; title?: unknown; metadata?: unknown }>) {
    out.set(p.id, { slot: traceSlotOf(p.metadata, slots), name: typeof p.title === "string" ? p.title : null });
  }
  return out;
}

/**
 * The readiness of each job at `ready` among `jobs` whose packet can be
 * worked from. Jobs left out of the answer were not checked (not at
 * `ready`, or a packet problem): callers treat them as "not judged".
 */
export async function readinessOf(
  container: MedusaContainer,
  jobs: Array<{ id: string; stage: string | null; frame_product_id?: string | null }>,
): Promise<Map<string, Readiness>> {
  const atReady = jobs.filter((j) => j.stage === "ready");
  const out = new Map<string, Readiness>();
  if (atReady.length === 0) return out;
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  const [stock, slots] = await Promise.all([
    lms.lensStockOfReadyJobs(atReady.map((j) => j.id)),
    traceSlotsOf(
      container,
      atReady.map((j) => j.frame_product_id ?? "").filter(Boolean),
    ),
  ]);
  for (const j of atReady) {
    const notStocked = stock.get(j.id);
    if (notStocked === undefined) continue;
    const slot = j.frame_product_id ? slots.get(j.frame_product_id) ?? null : null;
    out.set(j.id, { lens_not_stocked: notStocked, frame_traced: slot !== null });
  }
  return out;
}

/** One open alert for Klear Operations (spec 2.3.5.5). No prescription,
 *  no SKU, no frame: the kind says what to fix. */
export type LabAlert = {
  order_id: string;
  lab_job_id: string;
  kind: "lens_not_stocked" | "frame_not_traced";
  /** When the system held the job for this kind; when it never has (the
   *  check failed before `lab-readiness` ran), when it reached `ready`. */
  since: string | null;
};

const ALERT_COLUMNS = new Set(["lens_not_stocked", "frame_not_traced"]);

/**
 * The full current list of open lab alerts: every job the board puts in
 * "Lens not stocked" or "Frame not traced", by the board's own rule, so
 * the feed and the board never disagree. A cancelled job is not on the
 * queue, so never here.
 */
export async function labAlerts(container: MedusaContainer): Promise<LabAlert[]> {
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  const queue = await lms.listQueue();
  const ready = await readinessOf(container, queue);
  const open = queue
    .map((job) => ({ job, column: boardColumn({ ...job, ...(ready.get(job.id) ?? {}) }) }))
    .filter((x) => ALERT_COLUMNS.has(x.column) && x.job.stage !== "cancelled");
  const held = await lms.latestSystemHolds(open.map((x) => x.job.id));
  return open.map(({ job, column }) => {
    const at = held.get(job.id)?.get(column) ?? job.stage_since ?? null;
    return {
      order_id: job.order_id,
      lab_job_id: job.id,
      kind: column as LabAlert["kind"],
      since: at ? new Date(at).toISOString() : null,
    };
  });
}
