import {
  ScanBuffer,
  StartedOnly,
  classifyScan,
  eyeForLens,
  eyesNeeded,
  failureTitle,
  hasMeterPanel,
  jobRef,
  lastIssuedEyes,
  meterNumber,
  meterReading,
  pathForJob,
  readingInWords,
  recordPick,
  toleranceLines,
  type KeyPress,
} from "../station";
import type { Packet } from "../lab";
import { DONE_ACTION, STATIONS, STATION_STAGES, stationOf } from "../../../modules/lms/stations";
import { LENS_TYPES } from "../../../modules/lms/types";
import { STAGES, decide, type JobState } from "../../../modules/lms/production";
import { LAB_ACTIONS } from "../../../api/admin/lab-jobs/production-http";

const THAI: Record<string, string> = { L: "ส", A: "ฟ", B: "ิ", J: "่", O: "น" };

/** The keys a US-keyboard scanner sends for a text, `gap` ms apart. */
function keys(text: string, { gap = 5, thai = false, caps = false, at = 1000 } = {}): KeyPress[] {
  const out: KeyPress[] = [];
  let t = at;
  const add = (key: string, code: string, shiftKey: boolean) => out.push({ key, code, shiftKey, timeStamp: (t += gap) });
  for (const c of text) {
    if (/[a-z]/i.test(c)) {
      const upper = c === c.toUpperCase();
      if (upper) add("Shift", "ShiftLeft", true);
      const k = thai ? (THAI[c.toUpperCase()] ?? "ก") : upper !== caps ? c.toUpperCase() : c.toLowerCase();
      add(k, `Key${c.toUpperCase()}`, upper);
    } else if (/\d/.test(c)) add(thai ? "ๅ" : c, `Digit${c}`, false);
    else if (c === "-") add(thai ? "ข" : "-", "Minus", false);
    else if (c === "_") add(thai ? "็" : "_", "Minus", true);
    else throw new Error(`no key for ${c}`);
  }
  add("Enter", "Enter", false);
  return out;
}
const scanOf = (presses: KeyPress[], buffer = new ScanBuffer()) => presses.map((p) => buffer.press(p).scan).filter((s) => s !== null);

const JOB = "labjob_01MAV3XRG7T2NFPMYH8RSJW2MV";

describe("reading the scanner (spec 5.3)", () => {
  it("reads a job card and a lens label, whatever the keyboard language or Caps Lock", () => {
    for (const how of [{}, { thai: true }, { caps: true }]) {
      expect(scanOf(keys(JOB, how)).map((s) => classifyScan(s!))).toEqual([{ kind: "job", id: JOB }]);
      expect(scanOf(keys("LENS-SV-156-M225-M050", how)).map((s) => classifyScan(s!))).toEqual([
        { kind: "lens", sku: "LENS-SV-156-M225-M050" },
      ]);
    }
  });

  it("reads a digit pad, and a scanner that sends no key codes", () => {
    const press = (key: string, code: string, i: number) => ({ key, code, shiftKey: false, timeStamp: i });
    expect(scanOf([..."1234"].map((c, i) => press(c, `Numpad${c}`, i)).concat(press("Enter", "NumpadEnter", 9)))).toEqual(["1234"]);
    expect(scanOf([...JOB].map((c, i) => press(c, "", i)).concat(press("Enter", "", 99)))).toEqual([JOB.toUpperCase()]);
  });

  it("does not take a person's typing for a scan", () => {
    expect(scanOf(keys(JOB, { gap: 101 }))).toEqual([]);
    // Typed slowly, then a late Enter; and an Enter alone.
    const late = keys("LENS-A");
    late[late.length - 1].timeStamp += 500;
    expect(scanOf(late)).toEqual([]);
    expect(scanOf([{ key: "Enter", code: "Enter", shiftKey: false, timeStamp: 1 }])).toEqual([]);
    // Two quick keys and Enter are not a barcode: the Enter stays a press.
    const buffer = new ScanBuffer();
    expect(keys("ab").map((k) => buffer.press(k)).pop()).toEqual({ inBurst: false, scan: null });
  });

  it("keeps only the scan when a key was pressed a moment before, and reads two scans in a row", () => {
    const buffer = new ScanBuffer();
    buffer.press({ key: "g", code: "KeyG", shiftKey: false, timeStamp: 500 });
    expect(scanOf(keys(JOB), buffer)).toHaveLength(1);
    expect(scanOf(keys("LENS-SV-156-P000-M000", { at: 5000 }), buffer)).toEqual(["LENS-SV-156-P000-M000"]);
  });

  it("holds back every key of a burst after the first, and its Enter", () => {
    const buffer = new ScanBuffer();
    const taken = keys("lens-a").map((k) => buffer.press(k).inBurst);
    expect(taken).toEqual([false, true, true, true, true, true, true]);
  });

  it("knows a job, a lens and anything else", () => {
    expect(classifyScan(` ${JOB.toLowerCase()} `)).toEqual({ kind: "job", id: JOB });
    for (const other of ["", "8850999320014", "labjob_", "labjob_../../x", "labjob_01MAV3XRG7T2?x=1", "LENS-", "LENS-A B", "https://x"]) {
      expect([other, classifyScan(other).kind]).toEqual([other, other === "LENS-" ? "lens" : "unknown"]);
    }
    expect(pathForJob(JOB, null)).toBe(`/lab/${JOB}`);
    expect(pathForJob(JOB, "edge")).toBe(`/lab/stations?job=${JOB}`);
    expect(jobRef(JOB)).toBe("lab-8RSJW2MV");
  });
});

const lens = (sku: string | null) => ({ sku, sku_problem: null, as_cut: null, power_problem: null, edge_pd: null });
const packetOf = (right: string | null, left: string | null, lens_type = "single_vision") =>
  ({ lens_type, lens: lens_type === "non_prescription" ? undefined : { right: lens(right), left: lens(left) } }) as unknown as Packet;

describe("ticking the lenses at Pick (spec 6.5.3)", () => {
  const both = eyesNeeded({});

  it("ticks the eye that needs the lens, right first when both do, and nothing else", () => {
    expect(both).toEqual(["R", "L"]);
    const p = packetOf("LENS-A", "LENS-B");
    expect(eyeForLens(p, both, {}, "LENS-B")).toBe("L");
    expect(eyeForLens(p, both, {}, "LENS-C")).toBeNull();
    expect(eyeForLens(p, both, { L: "LENS-B" }, "LENS-B")).toBeNull();
    const same = packetOf("LENS-A", "LENS-A");
    expect(eyeForLens(same, both, {}, "LENS-A")).toBe("R");
    expect(eyeForLens(same, both, { R: "LENS-A" }, "LENS-A")).toBe("L");
    expect(eyeForLens(same, both, { R: "LENS-A", L: "LENS-A" }, "LENS-A")).toBeNull();
    expect(eyeForLens(same, both, { R: undefined, L: "LENS-A" }, "LENS-A")).toBe("R");
  });

  it("asks only for the eye being replaced", () => {
    const needed = eyesNeeded({ reissue_eyes: ["L"] });
    expect(needed).toEqual(["L"]);
    expect(eyeForLens(packetOf("LENS-A", "LENS-B"), needed, {}, "LENS-A")).toBeNull();
    expect(eyeForLens(packetOf("LENS-A", "LENS-A"), needed, {}, "LENS-A")).toBe("L");
  });

  it("never ticks an eye whose lens could not be worked out, and takes any plano lens for plano", () => {
    expect(eyeForLens(packetOf(null, "LENS-B"), both, {}, "LENS-A")).toBeNull();
    const plano = packetOf(null, null, "non_prescription");
    expect(eyeForLens(plano, both, {}, "LENS-SV-156-P000-M000")).toBe("R");
    expect(eyeForLens(plano, both, {}, "LENS-SV-156-M200-M000")).toBeNull();
  });

  it("knows which eyes the latest issue was for", () => {
    const issue = (seq: number, lenses: unknown) => ({ action: "LENS_ISSUED", seq, detail: { lenses } });
    const two = issue(3, [{ eye: "R", sku: "A" }, { eye: "L", sku: "B" }]);
    expect(lastIssuedEyes([issue(6, [{ eye: "L", sku: "B" }]), two])).toEqual(["L"]);
    expect(lastIssuedEyes([two])).toEqual(["R", "L"]);
    expect(lastIssuedEyes([issue(3, ["A", "B"])])).toBeNull();
    expect(lastIssuedEyes([])).toBeNull();
  });
});

describe("Done at Pick (spec 6.1.1)", () => {
  const at = (stage_version: number) => ({ stage_version });
  const lenses = [{ eye: "R" as const, sku: "LENS-A" }, { eye: "L" as const, sku: "LENS-B" }];
  const issue = (v: number) => ["LENS_ISSUED", at(v), { lens_R: "LENS-A", lens_L: "LENS-B" }, { lenses }];

  it("starts the job, then issues on the version that answered", async () => {
    const post = jest.fn().mockResolvedValueOnce({ job: at(2) }).mockResolvedValueOnce({ job: at(3) });
    await recordPick(post, "ready", at(1), lenses);
    expect(post.mock.calls).toEqual([["PRINTED", at(1), {}], issue(2)]);
  });

  it("only issues when the job was already started: the next press after a half-done one", async () => {
    const post = jest.fn().mockResolvedValue({ job: at(3) });
    await recordPick(post, "printed", at(2), lenses);
    expect(post.mock.calls).toEqual([issue(2)]);
  });

  it("issues nothing when the start is refused, and says what happened in each case", async () => {
    const refused = { status: 409, message: "moved" };
    const post = jest.fn().mockRejectedValue(refused);
    await expect(recordPick(post, "ready", at(1), lenses)).rejects.toBe(refused);
    expect(post).toHaveBeenCalledTimes(1);
    const half = jest.fn().mockResolvedValueOnce({ job: at(2) }).mockRejectedValueOnce(refused);
    const err = await recordPick(half, "ready", at(1), lenses).catch((e) => e);
    expect(err).toBeInstanceOf(StartedOnly);
    expect([refused, err, new Error("network"), new StartedOnly(new Error("network"))].map(failureTitle)).toEqual([
      "NOT RECORDED", "STARTED, LENSES NOT ISSUED", "NO ANSWER, CHECK THE JOB", "NO ANSWER, CHECK THE JOB",
    ]);
  });
});

describe("what the lensmeter should read (spec 6.3.6)", () => {
  it("writes numbers as the LM-700 does", () => {
    expect([-2, 0, -0, 0.25, -12.5, -0.001].map(meterNumber)).toEqual(["-2.00", "+0.00", "+0.00", "+0.25", "-12.50", "+0.00"]);
  });

  it("marks the boxes to match at each station", () => {
    const power = { sph: -2, cyl: -0.5, axis: 90 };
    expect(meterReading(power, "pick")).toEqual({ S: "-2.00", C: "-0.50", A: "---", match: { S: true, C: true, A: false } });
    for (const at of ["edge", "qc"] as const) {
      expect(meterReading(power, at)).toEqual({ S: "-2.00", C: "-0.50", A: "90", match: { S: true, C: true, A: true } });
      expect(meterReading({ sph: 1, cyl: 0, axis: null }, at)).toMatchObject({ C: "+0.00", A: "180", match: { A: false } });
    }
    expect(readingInWords("L", meterReading(power, "pick"))).toBe("Expected LM-700 reading, left lens: S -2.00, C -0.50");
    expect(readingInWords("R", meterReading(power, "qc"))).toMatch(/A 90$/);
  });

  it("gives the axis tolerance at QC only, and only with a cylinder", () => {
    const power = { sph: -2, cyl: -0.5, axis: 90 };
    expect(toleranceLines(power, "qc").join(" ")).toMatch(/±0\.12 S and ±0\.09 C.*±9°/);
    // Every reading of a lens this weak is taken again at the fine step.
    expect(toleranceLines(power, "pick")[0]).toMatch(/always read this lens again at 0\.01/);
    expect(toleranceLines({ sph: -5, cyl: -0.5, axis: 90 }, "pick")[0]).toMatch(/One step off: re-centre/);
    expect(toleranceLines(power, "pick").join(" ")).not.toMatch(/°/);
    expect(toleranceLines({ sph: -2, cyl: 0, axis: null }, "qc").join(" ")).not.toMatch(/°/);
  });

  it("is shown for the single-power lens types only", () => {
    expect(LENS_TYPES.filter(hasMeterPanel).sort()).toEqual(["polarised_sport", "readers", "single_vision"]);
  });
});

describe("the stations (spec 6.1)", () => {
  it("has each stage at one station at most, and Done is a step the rules take there and a lab account may record", () => {
    const staged = STATIONS.flatMap((s) => [...STATION_STAGES[s]]);
    expect(new Set(staged).size).toBe(staged.length);
    expect(STAGES.filter((s) => stationOf(s) === null).sort()).toEqual(
      ["cancelled", "delivered", "labelled", "packed", "received_from_lab", "sent_to_lab"].sort(),
    );
    for (const [station, action] of Object.entries(DONE_ACTION)) {
      const stage = STATION_STAGES[station as keyof typeof DONE_ACTION][0];
      const job: JobState = { stage, remake_count: 0, on_hold: false, cut_question_pending: false, next_issue_reason: "order" };
      const next = STATIONS[STATIONS.indexOf(station as never) + 1];
      expect([action, LAB_ACTIONS.has(action)]).toEqual([action, true]);
      expect([station, stationOf(decide(job, action).to_stage)]).toEqual([station, next ?? null]);
    }
  });
});
