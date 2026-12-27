// The lens a job needs, worked out from its packet (spec PHASE-1-SPEC.md,
// section 2): the power the lens is cut to, the stock SKU that carries that
// power, the PD it is edged at, and the lensmeter tolerances it is checked
// against. Pure functions: no database, no clock.
//
// The SKU reveals the power, so it is prescription data. Nothing here stores
// it; callers show it only behind a recorded packet view (spec 2.1, 2.4).

import { LENS_TYPES, type LensType, type PrescriptionData } from "./types";

export type Eye = "right" | "left";
export const EYES: readonly Eye[] = ["right", "left"] as const;

/** Readers are edged on the near PD: the distance PD less this, per eye
 *  (3 mm for the pair). Chris, 2026-12-08 (spec 2.2). */
export const READERS_NEAR_PD_OFFSET_MM = 1.5;

/** The power a lens is cut to: minus cylinder, and for readers the ADD is
 *  in the sphere. `axis` is null exactly when `cyl` is 0. */
export interface AsCutPower {
  sph: number;
  cyl: number;
  axis: number | null;
}

// The reasons below never carry a prescription value: they are shown only
// inside a recorded packet view, but a later caller (a hold reason, a log)
// must be able to use them without leaking the power.
export type PowerResult = { ok: true; power: AsCutPower } | { ok: false; reason: string };
export type SkuResult = { ok: true; sku: string; power: AsCutPower } | { ok: false; reason: string };

/** Lens types cut from a stock single-vision lens, so they have a SKU in
 *  the `LENS-SV-` format. The others (progressives, polarised sport) are
 *  not sold yet (the storefront accepts single vision only) and have no
 *  stock SKU format; `non_prescription` has no power. */
const STOCK_SV_TYPES: ReadonlySet<LensType> = new Set<LensType>(["single_vision", "readers"]);

/** A number as whole hundredths, or null when it is not a finite number.
 *  Rounding to hundredths absorbs float noise from JSON (-2.2500000001):
 *  a value within 0.005 D of a hundredth is read as that hundredth. The
 *  0.25-grid check then refuses anything else; nothing is rounded to the
 *  grid itself. */
function hundredths(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const h = Math.round(v * 100);
  // `-0` and 0 are the same power.
  return h === 0 ? 0 : h;
}

const onQuarterGrid = (h: number): boolean => h % 25 === 0;
const fromHundredths = (h: number): number => (h === 0 ? 0 : h / 100);

/**
 * Steps 1 and 4 of spec 2.2: the as-cut power of one eye.
 *
 * 1. Plus cylinder is converted to minus cylinder: sph + cyl, −cyl, axis ± 90.
 * 2. Sphere and cylinder must be on the 0.25 grid; never rounded.
 * 3. For `readers`, the eye's ADD (none counts as 0, and must be on the
 *    grid) is added to the sphere. The order against step 1 does not
 *    matter: (sph + add) + cyl = (sph + cyl) + add.
 *
 * Other lens types ignore ADD. `non_prescription` has no power.
 */
export function lensPowerForEye(
  lensType: LensType,
  sph: unknown,
  cyl: unknown,
  axis: unknown,
  add: unknown,
): PowerResult {
  if (lensType === "non_prescription") return { ok: false, reason: "no prescription (plano lenses)" };
  const s = hundredths(sph);
  const c = cyl === null || cyl === undefined ? 0 : hundredths(cyl);
  if (s === null) return { ok: false, reason: "sphere is missing" };
  if (c === null) return { ok: false, reason: "cylinder is not a number" };
  if (!onQuarterGrid(s)) return { ok: false, reason: "sphere is not in 0.25 steps" };
  if (!onQuarterGrid(c)) return { ok: false, reason: "cylinder is not in 0.25 steps" };

  let a: number | null = null;
  if (c !== 0) {
    if (typeof axis !== "number" || !Number.isInteger(axis) || axis < 0 || axis > 180) {
      return { ok: false, reason: "axis must be a whole number from 0 to 180 when there is a cylinder" };
    }
    // 0 and 180 are the same meridian; the LM-700 writes 180.
    a = axis === 0 ? 180 : axis;
  }

  let add100 = 0;
  if (lensType === "readers" && add !== null && add !== undefined) {
    const h = hundredths(add);
    if (h === null) return { ok: false, reason: "ADD is not a number" };
    if (!onQuarterGrid(h)) return { ok: false, reason: "ADD is not in 0.25 steps" };
    if (h < 0) return { ok: false, reason: "ADD must be positive" };
    add100 = h;
  }

  let outS = s + add100;
  let outC = c;
  if (c > 0) {
    outS = outS + c;
    outC = -c;
    a = (a as number) > 90 ? (a as number) - 90 : (a as number) + 90;
  }
  return {
    ok: true,
    power: { sph: fromHundredths(outS), cyl: fromHundredths(outC), axis: outC === 0 ? null : a },
  };
}

/** `P225`, `M050`, `P000`: sign, then hundredths of a dioptre in three digits. */
function token(v: number): string {
  const h = Math.round(Math.abs(v) * 100);
  return (v < 0 ? "M" : "P") + String(h).padStart(3, "0");
}

/** The index as the SKU writes it: 1.56 → `156`. Null for anything that is
 *  not a two-decimal index between 1 and 2. */
function indexToken(index: unknown): string | null {
  const h = hundredths(index);
  if (h === null || h <= 100 || h >= 200) return null;
  return String(h);
}

/**
 * Spec 2.1 and 2.2: the stock SKU of one eye, `LENS-SV-<index>-<sph>-<cyl>`,
 * from the as-cut power. Whether Klear carries it is the stocked list
 * (spec 2.3), not this function.
 */
export function lensSkuForEye(
  index: unknown,
  lensType: LensType,
  sph: unknown,
  cyl: unknown,
  axis: unknown,
  add: unknown,
): SkuResult {
  if (!STOCK_SV_TYPES.has(lensType)) {
    return {
      ok: false,
      reason:
        lensType === "non_prescription"
          ? "no prescription (plano lenses)"
          : `no stock lens SKU for ${lensType.replace(/_/g, " ")} lenses`,
    };
  }
  const ix = indexToken(index);
  if (ix === null) return { ok: false, reason: "lens index is missing or not an index like 1.56" };
  const p = lensPowerForEye(lensType, sph, cyl, axis, add);
  if (!p.ok) return p;
  // A cylinder of 0 is written M000: the SKU always names a cylinder.
  const cylToken = p.power.cyl === 0 ? "M000" : token(p.power.cyl);
  return { ok: true, sku: `LENS-SV-${ix}-${token(p.power.sph)}-${cylToken}`, power: p.power };
}

/** A per-eye PD outside this range (mm) is a data fault, not a face: a
 *  0 or a binocular PD (62) stored per eye. 17 leaves room for small
 *  children (a binocular PD of 34 to 40, split in two). */
export const PD_PER_EYE_MM = { min: 17, max: 45 } as const;

/** Spec 2.2: the PD to edge at, per eye. Readers: the near PD, whatever
 *  the ADD. Null when the packet has no PD, or one no eye could have. */
export function pdForEye(lensType: LensType, pd: unknown): number | null {
  if (typeof pd !== "number" || !Number.isFinite(pd)) return null;
  if (pd < PD_PER_EYE_MM.min || pd > PD_PER_EYE_MM.max) return null;
  const v = lensType === "readers" ? pd - READERS_NEAR_PD_OFFSET_MM : pd;
  return Math.round(v * 100) / 100;
}

/** What the packet route adds to a packet (spec 6.3.1.1), per eye. */
export interface LensFieldsOfEye {
  /** The stock SKU, or null with `sku_problem` saying why. */
  sku: string | null;
  sku_problem: string | null;
  /** The as-cut power, or null with `power_problem` saying why. */
  as_cut: AsCutPower | null;
  power_problem: string | null;
  /** The PD to edge at (near PD for readers), or null with `pd_problem`
   *  saying why. */
  edge_pd: number | null;
  pd_problem: string | null;
}
export type LensFields = Record<Eye, LensFieldsOfEye>;

/** Minimal packet shape this reads: the stored packet, as JSON. */
interface PacketLike {
  lens_type?: unknown;
  lens_index?: unknown;
  prescription?: unknown;
}

/**
 * The computed lens fields for a packet, or null when it has no
 * prescription to work from (plano, or a packet without one).
 */
export function lensFieldsOf(packet: PacketLike): LensFields | null {
  const rx = packet.prescription as Partial<PrescriptionData> | null | undefined;
  const lensType = packet.lens_type as LensType;
  if (!rx || typeof rx !== "object" || !LENS_TYPES.includes(lensType)) return null;
  // Plano lenses have no power to work out, whatever the packet carries.
  if (lensType === "non_prescription") return null;
  const out = {} as LensFields;
  for (const eye of EYES) {
    const sph = rx[`sph_${eye}`];
    const cyl = rx[`cyl_${eye}`];
    const axis = rx[`axis_${eye}`];
    const add = rx[`add_${eye}`];
    const power = lensPowerForEye(lensType, sph, cyl, axis, add);
    const sku = lensSkuForEye(packet.lens_index, lensType, sph, cyl, axis, add);
    const pd = rx[`pd_${eye}`];
    const edgePd = pdForEye(lensType, pd);
    out[eye] = {
      sku: sku.ok ? sku.sku : null,
      sku_problem: sku.ok ? null : sku.reason,
      as_cut: power.ok ? power.power : null,
      power_problem: power.ok ? null : power.reason,
      edge_pd: edgePd,
      pd_problem:
        edgePd !== null
          ? null
          : typeof pd === "number" && Number.isFinite(pd)
            ? `PD is outside ${PD_PER_EYE_MM.min} to ${PD_PER_EYE_MM.max} mm per eye`
            : "PD is missing",
    };
  }
  return out;
}

const LETTER_EYE = { R: "right", L: "left" } as const;

/**
 * Spec 6.5.4.2: why these lenses cannot be issued for this packet, or null
 * when they can: exactly one for each eye to issue, each with that eye's
 * own SKU. The answer never names the expected SKU (it is the power).
 *
 * Plano lenses have no expected SKU (`lensFieldsOf` is null for them), so
 * any lens is taken except one whose SKU says it has a power.
 */
export function lensPiecesRefusal(
  packet: Record<string, unknown> | null | undefined,
  toIssue: readonly ("R" | "L")[],
  pieces: ReadonlyArray<{ eye: "R" | "L"; sku: string }>,
): string | null {
  if (pieces.length !== toIssue.length || !toIssue.every((e) => pieces.some((p) => p.eye === e))) {
    return `scan one lens for each eye to issue (${toIssue.join(" and ")})`;
  }
  const lens = packet ? lensFieldsOf(packet) : null;
  if (lens === null) {
    if (packet?.lens_type !== "non_prescription") return "this job's packet does not say which lenses it needs";
    return pieces.some((p) => !isPlanoLensSku(p.sku)) ? "not this job's lens" : null;
  }
  for (const p of pieces) {
    const expected = lens[LETTER_EYE[p.eye]].sku;
    if (expected === null) return `no stock lens can be issued for the ${p.eye} eye of this job`;
    if (expected !== p.sku) return `not this job's lens (${p.eye})`;
  }
  return null;
}

/** A lens SKU that names no power, or only zero powers: what a plano job
 *  takes. Anything that is not a lens, or names a power in any position
 *  (`-M200`, `-M200-M050`), is not. */
export function isPlanoLensSku(sku: string): boolean {
  return /^LENS-[A-Z0-9]/.test(sku) && !/-[PM]\d*[1-9]\d*(?=-|$)/.test(sku);
}

/**
 * Why one eye cannot be replaced alone on this job, or null (spec 6.8.11).
 * A lens type with no stock SKU is made as a pair by the outside lab: one
 * eye alone could be neither issued here nor sent out.
 */
export function oneEyeRefusal(
  packet: Record<string, unknown> | null | undefined,
  eyes: ReadonlyArray<"R" | "L">,
): string | null {
  if (eyes.length !== 1 || !packet || packet.lens_type === "non_prescription") return null;
  const lens = lensFieldsOf(packet);
  return lens !== null && lens[LETTER_EYE[eyes[0]]].sku === null
    ? "this lens is not kept in stock and is made as a pair: choose both lenses"
    : null;
}

/** A remake whose prescription is fetched back needs both lenses: it may
 *  not be the one the lens in the glasses was made from (spec 6.8.12). */
export const RESTORED_NEEDS_BOTH =
  "the prescription is fetched again for this remake and may have changed since: choose both lenses";

// ─── Lensmeter tolerances (spec 6.3.6.4) ────────────────────────────────
//
// ISO 8980-1 (uncut lenses, Pick) back-vertex power tolerances, as tabled in
// the ABDO "Ophthalmic Standards Optical Tolerances" sheet (Essilor Product
// Information Guide 2019), single vision. ISO 21987 (mounted lenses, QC)
// uses the same power tolerances; its axis tolerances are wider than ISO
// 8980's, to allow for mounting, and are taken from the AS/NZS ISO
// 21987:2011 abridged table. Neither was read from the ISO text itself, and
// the edition behind the power table is not known: later editions may band
// the cylinder differently. Where they differ in Klear's range (|cyl| ≤ 2)
// this table is the stricter one.

/** Upper bounds (inclusive) of the bands of the meridian with the highest
 *  absolute power. Past the last bound is the last band. */
const MERIDIAN_BANDS = [3, 6, 9, 12, 20] as const;
/** Tolerance on the power of each meridian, per band. */
const MERIDIAN_TOL = [0.12, 0.12, 0.12, 0.18, 0.25, 0.37] as const;
/** Tolerance on the cylinder, by |cyl| (≤0.75, ≤4.00, ≤6.00, above), per band. */
const CYL_TOL: ReadonlyArray<{ upTo: number; tol: readonly number[] }> = [
  { upTo: 0.75, tol: [0.09, 0.12, 0.12, 0.12, 0.18, 0.25] },
  { upTo: 4, tol: [0.12, 0.12, 0.18, 0.18, 0.25, 0.25] },
  { upTo: 6, tol: [0.18, 0.18, 0.18, 0.25, 0.25, 0.37] },
  { upTo: Infinity, tol: [0.25, 0.25, 0.25, 0.25, 0.25, 0.37] },
];

function bandOf(maxMeridian: number): number {
  const i = MERIDIAN_BANDS.findIndex((upTo) => maxMeridian <= upTo + 1e-9);
  return i === -1 ? MERIDIAN_BANDS.length : i;
}

/** ± tolerance in dioptres on each meridian and on the cylinder. */
export function powerTolerance(power: AsCutPower): { meridian: number; cylinder: number } {
  const highest = Math.max(Math.abs(power.sph), Math.abs(power.sph + power.cyl));
  const band = bandOf(highest);
  const c = Math.abs(power.cyl);
  const row = CYL_TOL.find((r) => c <= r.upTo + 1e-9) as (typeof CYL_TOL)[number];
  return { meridian: MERIDIAN_TOL[band], cylinder: row.tol[band] };
}

/** ± tolerance in degrees on the axis of a mounted lens, or null when the
 *  cylinder is too weak for an axis to matter (below 0.125 D). */
export function axisTolerance(cyl: number): number | null {
  const c = Math.abs(cyl);
  if (c < 0.125) return null;
  if (c <= 0.25) return 16;
  if (c <= 0.5) return 9;
  if (c <= 0.75) return 6;
  if (c <= 1.5) return 4;
  if (c <= 2.5) return 3;
  return 2;
}

/** Degrees between two axes, treating 180 and 1 as neighbours. */
export function axisDifference(a: number, b: number): number {
  const d = Math.abs(a - b) % 180;
  return Math.min(d, 180 - d);
}
