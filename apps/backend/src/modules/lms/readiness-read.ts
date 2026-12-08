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

/** The edger trace slot of each product, or null for "no slot" (spec
 *  2.5.2.3). A product that no longer exists is absent from Query's answer
 *  and gets null. */
export async function traceSlotsOf(
  container: MedusaContainer,
  productIds: string[],
): Promise<Map<string, number | null>> {
  const ids = [...new Set(productIds.filter((p) => typeof p === "string" && p !== ""))];
  const out = new Map<string, number | null>(ids.map((id) => [id, null]));
  if (ids.length === 0) return out;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const query: any = container.resolve(ContainerRegistrationKeys.QUERY);
  const { data } = await query.graph({
    entity: "product",
    fields: ["id", "metadata"],
    filters: { id: ids },
  });
  const slots = edgerSlotCount();
  for (const p of (data ?? []) as Array<{ id: string; metadata?: unknown }>) {
    out.set(p.id, traceSlotOf(p.metadata, slots));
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
