import { createHash } from "crypto";
import { EYES, lensFieldsOf, type Eye } from "./lens-sku";

/**
 * The job card (spec PHASE-1-SPEC.md 3.2) and the hash that binds a card
 * to the packet it was made from (4.4). Pure: no database, no clock.
 *
 * The card is built from the packet at the moment the print agent fetches
 * it and is never stored. It carries the prescription as the lab cuts it,
 * and NOT the customer's name, phone, address or order number (3.2,
 * decided 2026-12-05).
 */

export const PRINT_KINDS = ["auto", "replacement", "warranty_remake", "reprint"] as const;
export type PrintKind = (typeof PRINT_KINDS)[number];

export const REPRINT_REASONS = ["lost", "damaged"] as const;
export type ReprintReason = (typeof REPRINT_REASONS)[number];

export const FAILURE_CODES = ["paper_out", "offline", "other"] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Stages at which a lost or damaged card can be printed again (spec 3.1.6.3). */
export const REPRINT_STAGES: ReadonlySet<string> = new Set([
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

/** Times a failed card is offered again before it waits for a person (4.5.5). */
export const MAX_PRINT_ATTEMPTS = 5;
/** A fetched card not confirmed within this is offered again (4.7). */
export const REOFFER_AFTER_MS = 2 * 60_000;
/** A printable job with no confirmed card for this long is "Card not printed" (4.7.1). */
export const CARD_NOT_PRINTED_AFTER_MS = 5 * 60_000;
/** The agent counts as offline after this long without a poll (4.7.2). */
export const AGENT_OFFLINE_AFTER_MS = 5 * 60_000;
/** Cards sent per poll (4.3.1). */
export const CARDS_PER_POLL = 20;

/** What the print agent renders. Every field is final text: the agent
 *  computes nothing. */
export type Card = {
  job_id: string;
  job_ref_short: string;
  due_label: string | null;
  kind: PrintKind;
  replaces_earlier: boolean;
  printed_at_label: string;
  rows: Array<{ eye: "R" | "L"; sph: string; cyl: string; axis: string; add: string; pd: string }>;
  table_note: string | null;
  pd_label: string;
  lenses: Array<{ eye: "R" | "L"; sku: string | null; problem: string | null }>;
  frame: { sku: string | null; name: string | null; trace_slot: number | null };
  lens_line: string;
};

/** Canonical JSON: object keys sorted, so equal packets hash equally. */
function canonical(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * SHA-256 of the stored packet in canonical form, leaving out
 * `submitted_at` (set to the time of each build, so a Retry that changes
 * nothing else must not void a good card). One-way; never the
 * prescription on its own.
 */
export function packetHash(packet: Record<string, unknown> | null | undefined): string {
  const { submitted_at: _ignored, ...rest } = (packet ?? {}) as Record<string, unknown>;
  return createHash("sha256").update(canonical(rest)).digest("hex");
}

const signed = (v: number): string => `${v > 0 ? "+" : ""}${v.toFixed(2)}`;
const EYE_LETTER: Record<Eye, "R" | "L"> = { right: "R", left: "L" };
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Bangkok wall time (UTC+7, no daylight saving). */
function bangkok(d: Date): Date {
  return new Date(d.getTime() + 7 * 3600_000);
}
const two = (n: number) => String(n).padStart(2, "0");

/** "Due SAT 14:05", Bangkok time. */
export function dueLabel(due: Date | string | null | undefined): string | null {
  if (!due) return null;
  const d = bangkok(new Date(due));
  if (Number.isNaN(d.getTime())) return null;
  return `Due ${WEEKDAYS[d.getUTCDay()]} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

function printedLabel(now: Date): string {
  const d = bangkok(now);
  return `Printed ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

const LENS_TYPE_NAMES: Record<string, string> = {
  single_vision: "Single vision",
  readers: "Readers",
  non_prescription: "Non-prescription",
};

/**
 * The card for a job, from its current packet. `traceSlot` is the frame's
 * edger trace slot (2.5), null when none; `dueAt` the job's due time, null
 * until the 24-hour clock is on the job.
 */
export function buildCard(input: {
  jobId: string;
  kind: PrintKind;
  packet: Record<string, unknown>;
  traceSlot: number | null;
  frameName?: string | null;
  dueAt?: Date | string | null;
  now: Date;
}): Card {
  const { packet } = input;
  const lensType = String(packet.lens_type ?? "");
  const readers = lensType === "readers";
  const rx = (packet.prescription ?? null) as Record<string, unknown> | null;
  const lens = lensFieldsOf(packet);

  const rows: Card["rows"] = [];
  const lenses: Card["lenses"] = [];
  for (const eye of EYES) {
    const l = lens?.[eye];
    const p = l?.as_cut ?? null;
    const add = rx?.[`add_${eye}`];
    rows.push({
      eye: EYE_LETTER[eye],
      // On a fault the power cells stay blank: the prescription as written
      // is not the lens to cut (2.2).
      sph: p ? signed(p.sph) : "",
      cyl: p && p.cyl !== 0 ? signed(p.cyl) : "",
      axis: p && p.axis !== null ? String(p.axis) : "",
      add: readers ? (p ? (typeof add === "number" && add !== 0 ? "(included)" : "none") : "") : typeof add === "number" && add !== 0 ? signed(add) : "",
      pd: l ? (l.edge_pd !== null ? l.edge_pd.toFixed(1) : "CHECK PD") : "",
    });
    lenses.push({
      eye: EYE_LETTER[eye],
      sku: l?.sku ?? null,
      problem: l ? (l.sku === null ? (l.sku_problem ?? "no lens SKU") : null) : lensType === "non_prescription" ? "plano" : "no lens SKU",
    });
  }

  const coatings = Array.isArray(packet.coating_addons) ? (packet.coating_addons as unknown[]).map(String) : [];
  const index = typeof packet.lens_index === "number" ? packet.lens_index.toFixed(2) : null;
  const lensLine = [LENS_TYPE_NAMES[lensType] ?? lensType.replace(/_/g, " "), index, ...coatings.map((c) => c.replace(/_/g, " "))]
    .filter(Boolean)
    .join(", ");

  return {
    job_id: input.jobId,
    job_ref_short: `lab-${input.jobId.slice(-8)}`,
    due_label: dueLabel(input.dueAt ?? null),
    kind: input.kind,
    replaces_earlier: input.kind === "replacement",
    printed_at_label: printedLabel(input.now),
    rows,
    table_note: readers ? "readers: SPH includes ADD" : null,
    pd_label: readers ? "near PD" : "PD",
    lenses,
    frame: {
      sku: typeof packet.frame_sku === "string" ? packet.frame_sku : null,
      name: input.frameName ?? null,
      trace_slot: input.traceSlot,
    },
    lens_line: lensLine,
  };
}
