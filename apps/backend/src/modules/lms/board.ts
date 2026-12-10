// What the lab's screens are told about a job besides its stored columns:
// which column of the queue board it sits in, whether it is overdue, and
// where a report's first week starts. Pure functions; the routes call them,
// so the screens hold no rules of their own.

import {
  bangkokDate,
  wouldAccept,
  type JobState,
  type PacketState,
  type Stage,
} from "./production";

/**
 * Hours a job may sit in a stage before the board calls it overdue.
 *
 * Glasses made in-house are produced the same day (the owner, 2026-11-21),
 * so a step at the bench is overdue after four hours: a job that has not
 * moved in half a working day will not finish that day. The other two are
 * still placeholders nobody has agreed: a week for an outside lab, three
 * days for a parcel the carrier has not delivered. A finished job has none.
 */
const BENCH_HOURS = 4;
export const OVERDUE_AFTER_HOURS: Partial<Record<Stage, number>> = {
  ready: BENCH_HOURS,
  printed: BENCH_HOURS,
  lens_issued: BENCH_HOURS,
  sent_to_lab: 7 * 24,
  received_from_lab: BENCH_HOURS,
  edged: BENCH_HOURS,
  mounted: BENCH_HOURS,
  qc_passed: BENCH_HOURS,
  qc_failed: BENCH_HOURS,
  packed: BENCH_HOURS,
  labelled: 3 * 24,
};

/**
 * Hours a job may wait in a column that is not a stage before it is called
 * overdue. Placeholders like the ones above. A customer who chose to send
 * the prescription later is given three days before the board flags it.
 */
export const OVERDUE_WAITING_HOURS: Record<string, number> = {
  question: BENCH_HOURS,
  packet_failed: BENCH_HOURS,
  waiting_rx: 3 * 24,
  lens_not_stocked: BENCH_HOURS,
  frame_not_traced: BENCH_HOURS,
  pull_and_shred: BENCH_HOURS,
  replace_card: BENCH_HOURS,
  card_not_printed: BENCH_HOURS,
};

/**
 * Columns that need ops, not the bench (spec 6.2.3): counted as "jobs need
 * ops" on every lab screen and kept out of station queues.
 */
export const NEEDS_OPS_COLUMNS: ReadonlySet<string> = new Set([
  "question",
  "packet_failed",
  "waiting_rx",
  "lens_not_stocked",
  "frame_not_traced",
  "pull_and_shred",
  "replace_card",
  "card_not_printed",
  "on_hold",
]);

export type BoardRow = {
  stage: Stage | string | null;
  status?: string | null;
  rx_redacted_at?: Date | string | null;
  on_hold: boolean;
  /** Which system hold the job is under; null for a person's or none. */
  hold_kind?: string | null;
  cut_question_pending: boolean;
  stage_since?: Date | string | null;
  created_at?: Date | string | null;
  /** From the readiness check (`readiness.ts`), passed in by the caller
   *  for a job at `ready`; absent when not checked. */
  lens_not_stocked?: boolean;
  frame_traced?: boolean;
  /** Card flags (`cardFlagsOf`), passed in by the caller; absent when not read. */
  card_shred?: boolean;
  card_replace?: boolean;
  card_not_printed?: boolean;
};

/**
 * The one column a job is shown in. What needs a person comes first: an
 * open cut-or-uncut question, then a packet that failed or is waiting for a
 * prescription before the lab has started (it cannot work from it), then a
 * lens Klear does not stock or a frame not in the edger (spec 2.3.5.3,
 * 2.5.4), then a hold, then the stage. Once the lab has started, the job
 * stays in its stage whatever happens to the packet's hand-off: the
 * glasses are where they are.
 *
 * The two readiness columns hold a job at `ready` whose check fails, AND a
 * job under that system hold: a job ops released without fixing anything
 * stays in the column, never in plain `ready` where nobody would see it.
 * Neither is read while the packet has a problem (`packetProblem`): a
 * stale packet in the changed-prescription window is never judged.
 */
export function boardColumn(job: BoardRow): string {
  if (job.cut_question_pending) return "question";
  // A cancelled or delivered job is on the board only for a printed card
  // to shred (spec 3.3).
  if ((job.stage === "cancelled" || job.stage === "delivered") && job.card_shred) return "pull_and_shred";
  const notStarted = job.stage === null || job.stage === "ready";
  if (notStarted && job.status === "failed") return "packet_failed";
  if (notStarted && job.status === "pending_rx") return "waiting_rx";
  const packetUsable = typeof job.status === "string" && packetProblem({ status: job.status, rx_redacted_at: job.rx_redacted_at }) === null;
  if (packetUsable) {
    const atReady = job.stage === "ready";
    if (job.hold_kind === "lens_not_stocked" || (atReady && job.lens_not_stocked === true)) return "lens_not_stocked";
    if (job.hold_kind === "frame_not_traced" || (atReady && job.frame_traced === false)) return "frame_not_traced";
  }
  // Cards (spec 3.3, 4.7), for a job at `ready` only: the old card of a
  // changed prescription first, then any printed card to find and shred,
  // then one that never printed. A job already in production stays in its
  // stage's queue, where the bench works it; the job screen says what is
  // wrong with its card.
  if (job.stage === "ready") {
    if (job.card_replace) return "replace_card";
    if (job.card_shred) return "pull_and_shred";
    if (job.card_not_printed) return "card_not_printed";
  }
  if (job.on_hold) return "on_hold";
  return job.stage ?? "none";
}

/**
 * Has the job waited longer than its column allows? In a stage, since it
 * entered the stage. With an open question or a packet problem, since it
 * entered its stage or, with no stage, since it was created. A held job is
 * not overdue: someone decided it should wait.
 */
export function isOverdue(job: BoardRow, now: Date): boolean {
  const column = boardColumn(job);
  if (column === "on_hold") return false;
  const hours = OVERDUE_WAITING_HOURS[column] ?? OVERDUE_AFTER_HOURS[column as Stage];
  if (hours === undefined) return false;
  const waitingSince = job.stage_since ?? (column in OVERDUE_WAITING_HOURS ? job.created_at : null);
  if (!waitingSince) return false;
  const since = new Date(waitingSince).getTime();
  if (Number.isNaN(since)) return false;
  return now.getTime() - since > hours * 3600_000;
}

/**
 * Why a job's packet cannot be shown to work from, or null when it can.
 * Not usable: one still waiting for a prescription or failed, one whose
 * prescription changed and is not rebuilt yet (the stored packet is then
 * the OLD one), a cancelled job, or one blanked after delivery.
 */
export function packetProblem(job: {
  status: string;
  rx_redacted_at?: Date | string | null;
}): string | null {
  if (job.status !== "queued" && job.status !== "submitting" && job.status !== "submitted") {
    return `this job has no packet to work from (it is ${job.status})`;
  }
  if (job.rx_redacted_at) {
    return "the prescription was removed from this job; rebuild the packet first";
  }
  return null;
}

/**
 * What the job screen may offer besides the production steps. Each mirrors
 * the check its route makes, so a shown button is one that will be accepted
 * (unless the job moves in between, which the route still refuses).
 *
 *   packet      show or print the packet
 *   retry       rebuild the packet of a job the lab has not started
 *   rx_changed  the customer's prescription changed during production
 *   warranty_remake  start a remake on a labelled or delivered job whose
 *               prescription was removed: it is fetched back first
 */
export function alsoOffered(
  job: JobState & PacketState,
): { packet: boolean; retry: boolean; rx_changed: boolean; warranty_remake: boolean } {
  const started = job.stage !== null && job.stage !== "ready";
  return {
    warranty_remake:
      (job.stage === "labelled" || job.stage === "delivered") &&
      Boolean(job.rx_redacted_at) &&
      job.status === "queued" &&
      // With the prescription back, would the remake itself be accepted?
      wouldAccept({ ...job, rx_redacted_at: null }, "REMAKE_STARTED"),
    packet: packetProblem(job) === null,
    // The Retry route also rebuilds a queued job the lab has not started.
    // That is offered only when there is something to fix: its
    // prescription was removed, and a rebuild puts it back.
    retry:
      !started &&
      (job.status === "failed" ||
        job.status === "pending_rx" ||
        (job.status === "queued" && Boolean(job.rx_redacted_at))),
    rx_changed: wouldAccept(job, "RX_CHANGED"),
  };
}

/**
 * The first day a report over the last `weeks` weeks covers: the Monday, in
 * Bangkok, of the earliest of those weeks. The current week counts as one.
 */
export function reportFrom(now: Date, weeks: number): string {
  const n = Number.isFinite(weeks) ? Math.min(Math.max(Math.trunc(weeks), 1), 52) : 12;
  const today = new Date(`${bangkokDate(now)}T00:00:00Z`);
  const sinceMonday = (today.getUTCDay() + 6) % 7;
  today.setUTCDate(today.getUTCDate() - sinceMonday - 7 * (n - 1));
  return today.toISOString().slice(0, 10);
}
