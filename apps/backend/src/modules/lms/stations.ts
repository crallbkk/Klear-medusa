// The bench stations (spec PHASE-1-SPEC.md 6.1): which jobs each one works
// on, and the step its Done button records. Pure, and read by both the
// station route and the station screen, so the two cannot disagree. Whether
// a step is possible on a given job is not decided here: that is `decide`.

import type { ProductionAction, Stage } from "./production";

export const STATIONS = ["pick", "edge", "mount", "qc", "pack"] as const;
export type Station = (typeof STATIONS)[number];

export function isStation(v: unknown): v is Station {
  return typeof v === "string" && (STATIONS as readonly string[]).includes(v);
}

/** The stages a station works on. Outside-lab stages, and a packed parcel,
 *  have no station (spec 6.1.4). */
export const STATION_STAGES: Record<Station, readonly Stage[]> = {
  pick: ["ready", "printed"],
  edge: ["lens_issued"],
  mount: ["edged"],
  qc: ["mounted", "qc_failed"],
  pack: ["qc_passed"],
};

/** The station a job at this stage is worked at, or null. */
export function stationOf(stage: string | null | undefined): Station | null {
  return STATIONS.find((s) => (STATION_STAGES[s] as readonly string[]).includes(stage ?? "")) ?? null;
}

/** The step Done records. Pick is not here: it records PRINTED (when the
 *  job is at `ready`) and then LENS_ISSUED (spec 6.1.1). */
export const DONE_ACTION: Record<Exclude<Station, "pick">, ProductionAction> = {
  edge: "EDGED",
  mount: "MOUNTED",
  qc: "QC_PASSED",
  pack: "PACKED",
};
