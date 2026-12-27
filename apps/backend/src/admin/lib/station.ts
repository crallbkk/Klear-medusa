// What the station screens work out, without React (spec PHASE-1-SPEC.md 5
// and 6): what a scanner typed, which lens a scan ticks, and the numbers the
// machines should show. Tested in `__tests__/station.unit.spec.ts`.

import {
  axisTolerance,
  isPlanoLensSku,
  powerTolerance,
  type AsCutPower,
} from "../../modules/lms/lens-sku";
import { isStation, type Station } from "../../modules/lms/stations";
import { shortId, stageLabel, tidySku, wasAnswered, type LabEvent, type LensOfEye, type Packet } from "./lab";

export type EyeLetter = "R" | "L";
export const EYE_OF = { R: "right", L: "left" } as const;
export const EYE_WORD: Record<EyeLetter, string> = { R: "Right", L: "Left" };

export const STATION_LABEL: Record<Station, string> = {
  pick: "Pick",
  edge: "Edge",
  mount: "Mount",
  qc: "QC",
  pack: "Pack",
};

/** A job's stage in the words of the bench. `ready` is "Ready to print" on
 *  the board, but a job at Pick has its card already. */
export function stageAtStation(stage: string | null | undefined): string {
  if (stage === "ready") return "Not started";
  if (stage === "printed") return "Started";
  return stage === "qc_failed" ? "Failed QC, decide" : stageLabel(stage ?? null);
}

/** The reference on the card and the screens (spec 5.1). */
export const jobRef = (id: string): string => `lab-${shortId(id)}`;

// ─── Scanning ───────────────────────────────────────────────────────────

/** Keys closer together than this are a scanner, not a person. */
export const SCAN_GAP_MS = 100;
/** Shorter than this, a burst is nothing Klear prints. */
const SCAN_MIN = 4;

export type KeyPress = { key: string; code: string; shiftKey: boolean; timeStamp: number };

const PUNCTUATION: Record<string, [string, string]> = {
  Minus: ["-", "_"],
  Equal: ["=", "+"],
  Period: [".", ">"],
  NumpadSubtract: ["-", "-"],
  NumpadDecimal: [".", "."],
  NumpadAdd: ["+", "+"],
};

/**
 * The character a scanner meant. Read from the physical key, as a US
 * keyboard has it, because that is what a scanner types: with Windows set to
 * Thai, `key` would be a Thai letter. Letters come out as capitals (nothing
 * Klear prints differs by case), so Caps Lock does not matter either. Null
 * for a key that is no character.
 */
export function scannedChar(e: Pick<KeyPress, "key" | "code" | "shiftKey">): string | null {
  const letter = /^Key([A-Z])$/.exec(e.code);
  if (letter) return letter[1];
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(e.code);
  if (digit && !(e.shiftKey && e.code.startsWith("Digit"))) return digit[1];
  const mark = PUNCTUATION[e.code];
  if (mark) return mark[e.shiftKey ? 1 : 0];
  return e.key.length === 1 ? e.key.toUpperCase() : null;
}

/**
 * Collects key presses into scans. `press` answers whether the key belongs
 * to a burst already under way (`inBurst`: nothing else should act on it),
 * and the whole text when an Enter ends one.
 */
export class ScanBuffer {
  private text = "";
  private last = -Infinity;

  press(e: KeyPress): { inBurst: boolean; scan: string | null } {
    const inBurst = this.text !== "" && e.timeStamp - this.last <= SCAN_GAP_MS;
    if (!inBurst) this.text = "";
    if (e.key === "Enter") {
      const scan = this.text.length >= SCAN_MIN ? this.text : null;
      this.reset();
      return { inBurst: scan !== null, scan };
    }
    const char = scannedChar(e);
    // Shift and the like between two characters are part of the burst.
    if (char === null) return { inBurst, scan: null };
    this.text += char;
    this.last = e.timeStamp;
    return { inBurst, scan: null };
  }

  reset(): void {
    this.text = "";
    this.last = -Infinity;
  }
}

export type Scan = { kind: "job"; id: string } | { kind: "lens"; sku: string } | { kind: "unknown" };

/** What a scan, or the same thing typed, is. */
export function classifyScan(text: string): Scan {
  const t = text.trim().toUpperCase();
  const job = /^LABJOB_([0-9A-Z]{8,40})$/.exec(t);
  // Ids are `labjob_` and capitals; the scanner's case is not relied on.
  if (job) return { kind: "job", id: `labjob_${job[1]}` };
  const sku = t.startsWith("LENS-") ? tidySku(t) : null;
  return sku ? { kind: "lens", sku } : { kind: "unknown" };
}

// ─── The lens ticks at Pick (spec 6.5.3) ────────────────────────────────

/** The SKU scanned for each eye. On the screen only, until Done. */
export type Ticks = Partial<Record<EyeLetter, string>>;

/** The eyes a job still needs a lens for: both, or the ones being replaced. */
export function eyesNeeded(job: { reissue_eyes?: string[] | null }): EyeLetter[] {
  const some = job.reissue_eyes;
  return (["R", "L"] as const).filter((e) => !some || some.length === 0 || some.includes(e));
}

/** The eye a scanned lens is for: the first still waiting for that SKU,
 *  right first. Null when no waiting eye needs it. The writer checks again. */
export function eyeForLens(packet: Packet, needed: EyeLetter[], ticks: Ticks, sku: string): EyeLetter | null {
  for (const eye of needed) {
    if (ticks[eye]) continue;
    if (packet.lens_type === "non_prescription") {
      if (isPlanoLensSku(sku)) return eye;
    } else if (packet.lens?.[EYE_OF[eye]].sku === sku) return eye;
  }
  return null;
}

/** The lenses of the job's latest issue: which eyes, or null when unknown
 *  (none issued, or issued before the eye was recorded). */
export function lastIssuedEyes(events: Array<Pick<LabEvent, "action" | "seq" | "detail">>): EyeLetter[] | null {
  const issue = [...events].sort((a, b) => b.seq - a.seq).find((e) => e.action === "LENS_ISSUED");
  const lenses = issue?.detail?.lenses;
  if (!Array.isArray(lenses)) return null;
  const eyes = lenses.map((l) => (l as { eye?: unknown } | null)?.eye);
  return eyes.every((e) => e === "R" || e === "L") ? (["R", "L"] as const).filter((e) => eyes.includes(e)) : null;
}

// ─── What the machines show ─────────────────────────────────────────────

/** Single-power lenses only: a progressive's reading depends on where it is
 *  read, and a plano has nothing to match (spec 6.3.6.1). */
export function hasMeterPanel(lensType: string): boolean {
  return lensType === "single_vision" || lensType === "polarised_sport" || lensType === "readers";
}

/** A power as the LM-700 writes it: two decimals, a sign always, "+0.00". */
export function meterNumber(v: number): string {
  const text = Math.abs(v).toFixed(2);
  return `${v < 0 && text !== "0.00" ? "-" : "+"}${text}`;
}

export type MeterReading = {
  S: string;
  C: string;
  A: string;
  /** The boxes to match; the others are not checked. */
  match: { S: boolean; C: boolean; A: boolean };
};

/** What the LM-700 should read for one eye (spec 6.3.6.3). An uncut lens at
 *  Pick has no axis yet: it reads wherever it happens to lie. */
export function meterReading(power: AsCutPower, at: "pick" | "edge" | "qc"): MeterReading {
  const axis = power.cyl !== 0 && power.axis !== null;
  return {
    S: meterNumber(power.sph),
    C: meterNumber(power.cyl),
    A: at === "pick" ? "---" : axis ? String(power.axis) : "180",
    match: { S: true, C: true, A: at !== "pick" && axis },
  };
}

/** The panel in words, for a person who cannot see it. */
export function readingInWords(eye: EyeLetter, r: MeterReading): string {
  const parts = [`S ${r.S}`, `C ${r.C}`, ...(r.match.A ? [`A ${r.A}`] : [])];
  return `Expected LM-700 reading, ${EYE_WORD[eye].toLowerCase()} lens: ${parts.join(", ")}`;
}

/** The lines under the panel (spec 6.3.6.4). */
export function toleranceLines(power: AsCutPower, at: "pick" | "edge" | "qc"): string[] {
  const t = powerTolerance(power);
  const lines = [
    `S and C must show these values at 0.25 steps. ${
      t.cylinder < 0.12
        ? "Then always read this lens again at 0.01 steps."
        : "One step off: re-centre and read again at 0.01 steps."
    } Pass within ±${t.meridian.toFixed(2)} S and ±${t.cylinder.toFixed(2)} C.`,
  ];
  const axis = axisTolerance(power.cyl);
  if (at === "qc" && axis !== null) lines.push(`A within ±${axis}°. 180 and 1 are neighbours.`);
  return lines;
}

/**
 * Done at Pick (spec 6.1.1): start the job if it has not started, then issue
 * the lenses, on the version the first step answered with. When only the
 * second fails, the error says the job has started.
 */
export async function recordPick<V>(
  post: (action: "PRINTED" | "LENS_ISSUED", on: V, values: Record<string, string>, detail?: Record<string, unknown>) => Promise<{ job: V }>,
  stage: string | null | undefined,
  on: V,
  lenses: Array<{ eye: EyeLetter; sku: string }>,
): Promise<void> {
  const values = Object.fromEntries(lenses.map((l) => [`lens_${l.eye}`, l.sku]));
  if (stage !== "ready") {
    await post("LENS_ISSUED", on, values, { lenses });
    return;
  }
  const started = (await post("PRINTED", on, {})).job;
  try {
    await post("LENS_ISSUED", started, values, { lenses });
  } catch (cause) {
    throw new StartedOnly(cause);
  }
}

/** The job was started, and issuing its lenses failed. */
export class StartedOnly extends Error {
  constructor(readonly why: unknown) {
    super("started, lenses not issued");
  }
}

/** What to say, large, when a step was not recorded as asked. */
export function failureTitle(err: unknown): string {
  const why = err instanceof StartedOnly ? err.why : err;
  if (!wasAnswered(why)) return "NO ANSWER, CHECK THE JOB";
  return err instanceof StartedOnly ? "STARTED, LENSES NOT ISSUED" : "NOT RECORDED";
}

/** Why a lens has nothing to show for it, or null. */
export function lensProblem(l: LensOfEye | undefined): string | null {
  return l ? (l.sku_problem ?? l.power_problem) : null;
}

// ─── The station this browser is at ─────────────────────────────────────

const STATION_KEY = "klear-lab-station";

/** Null when none was picked, or the browser keeps nothing. */
export function rememberedStation(): Station | null {
  try {
    const v = window.localStorage.getItem(STATION_KEY);
    return isStation(v) ? v : null;
  } catch {
    return null;
  }
}

export function rememberStation(station: Station): void {
  try {
    window.localStorage.setItem(STATION_KEY, station);
  } catch {
    // Private browsing: the station is asked for again next time.
  }
}

/** Where a scanned job card opens (spec 5.4). */
export function pathForJob(id: string, station: Station | null): string {
  return station ? `/lab/stations?job=${id}` : `/lab/${id}`;
}
