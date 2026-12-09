// Is a job at `ready` fit to be worked on? Two things the packet alone
// cannot say: whether Klear stocks the lens each eye needs (spec
// PHASE-1-SPEC.md 2.3) and whether the frame's shape is in the edger
// (2.5). Pure functions; `lab-readiness` and the board's callers read the
// data and pass it in.
//
// The SKU is prescription data (spec 2.1): nothing here returns or logs it.
// The checks answer yes or no.

import { lensFieldsOf, EYES } from "./lens-sku";
import type { HoldKind } from "./production";

/**
 * The stocked lens range, PROVISIONAL (spec 2.3.1): the opening lens order
 * is not placed yet (Chris, 2026-12-08), so this is a placeholder to be
 * rewritten from that order. Per index, a sphere range and the strongest
 * cylinder, all on the 0.25 grid, in hundredths of a dioptre. Minus
 * cylinder only (the SKU is always minus cylinder).
 *
 * Kept in code, not read from the stock snapshot: a snapshot that is empty
 * or late must not hold every job.
 */
export const STOCKED_RANGES: ReadonlyArray<{
  index: string;
  sph: { min: number; max: number };
  cylMin: number;
}> = [
  { index: "156", sph: { min: -800, max: 600 }, cylMin: -200 },
  { index: "167", sph: { min: -800, max: 600 }, cylMin: -200 },
];

const LENS_SKU = /^LENS-SV-(\d{3})-([PM])(\d{3,4})-M(\d{3,4})$/;

/** Is this SKU on the stocked list? */
export function isStockedSku(sku: string): boolean {
  const m = LENS_SKU.exec(sku);
  if (!m) return false;
  const range = STOCKED_RANGES.find((r) => r.index === m[1]);
  if (!range) return false;
  const sph = (m[2] === "M" ? -1 : 1) * Number(m[3]);
  const cyl = -Number(m[4]);
  if (sph % 25 !== 0 || cyl % 25 !== 0) return false;
  return sph >= range.sph.min && sph <= range.sph.max && cyl >= range.cylMin && cyl <= 0;
}

/**
 * Spec 2.3.2 and 2.4: does an eye of this packet need a lens Klear does
 * not stock (no SKU at all, a data fault, or a SKU off the list)? False
 * only for a non-prescription packet (plano), which needs no stock lens;
 * a packet whose lens fields cannot be read at all is a data fault, so
 * true.
 */
export function lensNotStocked(packet: Record<string, unknown> | null | undefined): boolean {
  if (!packet) return false;
  const lens = lensFieldsOf(packet);
  if (lens === null) return packet.lens_type !== "non_prescription";
  return EYES.some((eye) => {
    const sku = lens[eye].sku;
    return sku === null || !isStockedSku(sku);
  });
}

/** How many memory slots the edger has (spec 2.5.1: 500, to check on the
 *  machine). A setting: `LMS_EDGER_SLOTS`. */
export function edgerSlotCount(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.LMS_EDGER_SLOTS);
  return Number.isInteger(v) && v > 0 ? v : 500;
}

/**
 * Spec 2.5.1 and 2.5.2.3: the edger trace slot recorded on a frame
 * product's metadata (`edger_trace_slot`), or null for "no slot": no
 * product, no metadata, not a whole number, or out of range. A number
 * typed as text in the admin ("12") is read as 12.
 */
export function traceSlotOf(metadata: unknown, slots = edgerSlotCount()): number | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>).edger_trace_slot;
  const n = typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > slots) return null;
  return n;
}

/** What the readiness check found about one job at `ready`. */
export type Readiness = { lens_not_stocked: boolean; frame_traced: boolean };

/**
 * Spec 2.5.5.1: the system hold a job needs, in precedence order (lens,
 * then frame), or null when none applies.
 */
export function systemHoldKind(r: Readiness): HoldKind | null {
  if (r.lens_not_stocked) return "lens_not_stocked";
  if (!r.frame_traced) return "frame_not_traced";
  return null;
}

/** The fixed reason a system hold records (HOLD requires one). No value. */
export const HOLD_REASON: Record<HoldKind, string> = {
  lens_not_stocked: "lens not stocked",
  frame_not_traced: "frame not traced",
};
