import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { LMS_MODULE } from "../../../../modules/lms/service";
import type LmsModuleService from "../../../../modules/lms/service";
import { NEEDS_OPS_COLUMNS } from "../../../../modules/lms/board";
import { printerState } from "../../../../modules/lms/print-queue";
import { STATION_STAGES, isStation } from "../../../../modules/lms/stations";
import { captureException } from "../../../../lib/observability/sentry";
import { errorKind } from "../../../../lib/observability/error-kind";
import { readBoard, type BoardJob } from "../../lab-queue/read-board";

/** What a station's list shows of a job, to anyone. Nothing from the
 *  packet: no lens SKU, no power, no frame SKU (spec 6.2.2). Not the order
 *  either: the bench works by the job. */
const ROW = [
  "id",
  "stage",
  "stage_since",
  "created_at",
  "remake_count",
  "overdue",
  "status",
  "column",
  "card_shred",
  "card_replace",
  "card_not_printed",
] as const;

const time = (v: Date | string | null | undefined): number => (v ? new Date(v).getTime() : 0);

/**
 * GET /admin/lab-stations/[station]: one bench station's queue (spec 6.2),
 * for `pick`, `edge`, `mount`, `qc` or `pack`; anything else is a 404.
 *
 * Only jobs that station can work on now. A held job, or one in another
 * exception column, is left out and counted in `needs_ops`. At Pick a job
 * whose card has not printed yet is left out too (it cannot be started) and
 * counted in `waiting_for_card`.
 *
 * Oldest order first. Every job has the same 24 hours from its order, so
 * this is earliest-due first until the due time itself is on the job
 * (spec 7, the next PR).
 */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const station = req.params.station;
  if (!isStation(station)) {
    res.status(404).json({ type: "not_found", message: "there is no such station" });
    return;
  }
  const lms = req.scope.resolve(LMS_MODULE) as LmsModuleService;
  const now = new Date();
  const { jobs, truncated } = await readBoard(req.scope, now, "admin/lab-stations");

  // The board's column is the stage when nothing is in the way, and the
  // exception otherwise: so matching on it leaves the exceptions out.
  let here: BoardJob[] = jobs.filter((j) => (STATION_STAGES[station] as readonly string[]).includes(j.column));
  let waiting_for_card = 0;
  if (station === "pick") {
    const ready = here.filter((j) => j.column === "ready").map((j) => j.id);
    try {
      const printed = await lms.jobsWithPrintedCard(ready);
      const startable = here.filter((j) => j.column !== "ready" || printed.has(j.id));
      waiting_for_card = here.length - startable.length;
      here = startable;
    } catch (err) {
      // Listed rather than hidden: the writer still refuses to start one
      // without a card.
      console.error(`[admin/lab-stations] printed cards not read: ${errorKind(err)}`);
      captureException(new Error(`admin/lab-stations printed cards not read: ${errorKind(err)}`), {
        tags: { route: "admin/lab-stations" },
      });
    }
  }
  here.sort((a, b) => time(a.created_at) - time(b.created_at) || (a.id < b.id ? -1 : 1));

  res.json({
    station,
    jobs: here.map((job) => {
      const row: Record<string, unknown> = {};
      for (const key of ROW) if (key in job) row[key] = (job as unknown as Record<string, unknown>)[key];
      return row;
    }),
    waiting_for_card,
    needs_ops: jobs.filter((j) => NEEDS_OPS_COLUMNS.has(j.column)).length,
    truncated,
    printer: await printerState(lms, now),
  });
}
