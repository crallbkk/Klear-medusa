import type { MedusaContainer } from "@medusajs/framework/types";
import { MedusaError, Modules } from "@medusajs/framework/utils";
import { LMS_MODULE, failureKind, reportableError } from "../modules/lms/service";
import type LmsModuleService from "../modules/lms/service";
import type { ReadinessCandidate } from "../modules/lms/service";
import { ProductionError, type HoldKind } from "../modules/lms/production";
import { frameLineOf } from "../modules/lms/build-packet";
import { readinessOf } from "../modules/lms/readiness-read";
import { HOLD_REASON, systemHoldKind } from "../modules/lms/readiness";
import { captureException } from "../lib/observability/sentry";
import { sweepCards } from "../modules/lms/print-queue";

/**
 * Every minute: hold a job at `ready` that cannot be made, and release it
 * once it can (spec PHASE-1-SPEC.md 2.3.5, 2.5.3, 2.5.5).
 *
 *   1. A job with no `frame_product_id` (from before the column) gets it
 *      from its order, by the packet build's own frame-line choice.
 *   2. Each job is checked: is every eye's lens on the stocked list, and
 *      does the frame's product carry an edger trace slot?
 *   3. A job that fails is held under that kind (lens first, then frame).
 *      A job under a system hold whose cause changed has its kind swapped
 *      in one write; one whose cause is gone is released. A person's hold
 *      is never looked at, and a job a person released stays released
 *      until its prescription changes.
 *
 * Every write names the job's `event_seq` as read (`read_seq`, and in the
 * key), so the writer refuses it if anything happened to the job since:
 * the job is looked at again next minute. Nothing here reads or logs a
 * prescription value or a SKU; the check answers yes or no.
 */
export default async function labReadinessJob(container: MedusaContainer): Promise<void> {
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  // Job cards that went stale while the printer was down (the agent does
  // not poll then): the board shows them to shred or replace. Never stops
  // the readiness pass.
  try {
    await sweepCards(lms, new Date());
  } catch (err) {
    console.error(`[lab-readiness] card sweep failed: ${failureKind(err)}`);
    captureException(reportableError(err, "lab-readiness"), { tags: { job: "lab-readiness", action: "card-sweep" } });
  }
  const candidates = await lms.listReadinessCandidates();
  if (candidates.length === 0) return;

  await fillFrameProducts(container, lms, candidates);

  const [ready, releasedByPerson] = await Promise.all([
    readinessOf(container, candidates),
    lms.jobsReleasedByAPerson(candidates.filter((j) => !j.on_hold).map((j) => j.id)),
  ]);

  const tally = { held: 0, swapped: 0, released: 0, skipped: 0, errored: 0 };
  for (const job of candidates) {
    const r = ready.get(job.id);
    if (!r) continue; // not judged (its packet changed since the list)
    const want = systemHoldKind(r);
    const step = nextStep(job, want, releasedByPerson.has(job.id));
    if (!step) continue;
    try {
      await lms.applyProductionAction({
        job_id: job.id,
        action: step.action,
        idempotency_key: step.key,
        actor: { type: "system", id: "lab-readiness" },
        detail: step.detail,
      });
      tally[step.counts]++;
    } catch (err) {
      if (err instanceof ProductionError && (err.code === "conflict" || err.code === "not_allowed")) {
        // A person acted on the job at the same moment; look again next minute.
        // not_allowed has no other cause today; say so if one appears.
        if (err.code === "not_allowed") console.warn(`[lab-readiness] ${step.action} not allowed for job ${job.id}`);
        tally.skipped++;
        continue;
      }
      tally.errored++;
      if (err instanceof ProductionError && err.code === "key_reused") {
        // A key built from changing input: the job would be skipped every
        // minute without a word (spec 2.5.5.2a.1).
        console.error(`[lab-readiness] key reused for job ${job.id} (${step.action})`);
      } else {
        console.error(`[lab-readiness] ${step.action} failed for job ${job.id}: ${failureKind(err)}`);
      }
      captureException(reportableError(err, "lab-readiness"), {
        tags: { job: "lab-readiness", action: step.action },
        extra: { lab_job_id: job.id },
      });
    }
  }
  if (tally.held + tally.swapped + tally.released + tally.errored > 0) {
    console.info(
      `[lab-readiness] ${tally.held} held, ${tally.swapped} swapped, ${tally.released} released, ${tally.skipped} skipped, ${tally.errored} errored`,
    );
  }
}

const KEY_WORD: Record<HoldKind, string> = {
  lens_not_stocked: "unstocked",
  frame_not_traced: "untraced",
};

type Step = {
  action: "HOLD" | "RELEASE";
  key: string;
  detail: Record<string, unknown>;
  counts: "held" | "swapped" | "released";
};

/**
 * What to record on one job, or null for nothing. Pure; exported for tests.
 * `want` is the system hold the job needs now (null: none).
 */
export function nextStep(
  job: Pick<ReadinessCandidate, "id" | "on_hold" | "hold_kind" | "event_seq">,
  want: HoldKind | null,
  releasedByPerson: boolean,
): Step | null {
  const seq = job.event_seq;
  if (!job.on_hold) {
    if (want === null || releasedByPerson) return null;
    return {
      action: "HOLD",
      key: `hold-${KEY_WORD[want]}:${job.id}:${seq}`,
      detail: { reason: HOLD_REASON[want], kind: want, read_seq: seq },
      counts: "held",
    };
  }
  const current = job.hold_kind;
  // A person's hold: never the system's to touch.
  if (current === null) return null;
  if (want === null) {
    return {
      action: "RELEASE",
      key: `release-${KEY_WORD[current]}:${job.id}:${seq}`,
      detail: { kind: current, read_seq: seq },
      counts: "released",
    };
  }
  if (want === current) return null;
  return {
    action: "HOLD",
    key: `swap-hold:${want}:${job.id}:${seq}`,
    detail: { reason: HOLD_REASON[want], kind: want, read_seq: seq },
    counts: "swapped",
  };
}

/** Spec 2.5.2: give an older job its frame line's product, read from the
 *  order the way the packet build reads it. A job whose frame line cannot
 *  be found stays without one, and so is held as "frame not traced". */
async function fillFrameProducts(
  container: MedusaContainer,
  lms: LmsModuleService,
  candidates: ReadinessCandidate[],
): Promise<void> {
  const missing = candidates.filter((j) => !j.frame_product_id);
  if (missing.length === 0) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderModule: any = container.resolve(Modules.ORDER);
  for (const job of missing) {
    try {
      let order;
      try {
        order = await orderModule.retrieveOrder(job.order_id, { relations: ["items"] });
      } catch (err) {
        if (err instanceof MedusaError && err.type === MedusaError.Types.NOT_FOUND) continue;
        throw err;
      }
      const found = frameLineOf(order?.items ?? []);
      if (!found.ok) continue;
      const productId = (found.line as { product_id?: string | null }).product_id;
      if (typeof productId !== "string" || productId === "") continue;
      if (await lms.fillFrameProductId(job.id, productId)) job.frame_product_id = productId;
    } catch (err) {
      console.error(`[lab-readiness] frame product lookup failed for job ${job.id}: ${failureKind(err)}`);
      captureException(reportableError(err, "lab-readiness frame product"), {
        tags: { job: "lab-readiness", reason: "frame_product_failed" },
        extra: { lab_job_id: job.id },
      });
    }
  }
}

export const config = {
  name: "lab-readiness",
  // Every minute (spec 2.3.5.1): not tied to the print agent's poll, so it
  // works while the printer is offline.
  schedule: "* * * * *",
};
