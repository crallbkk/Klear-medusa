import {
  HOLD_REASON,
  edgerSlotCount,
  isStockedSku,
  lensNotStocked,
  systemHoldKind,
  traceSlotOf,
} from "../readiness";

describe("the provisional stocked list (spec 2.3.1)", () => {
  it.each([
    ["LENS-SV-156-M225-M050", true],
    ["LENS-SV-167-P600-M200", true],
    ["LENS-SV-156-M800-M000", true],
    ["LENS-SV-156-P000-M000", true],
    // Outside the range.
    ["LENS-SV-156-M825-M000", false],
    ["LENS-SV-156-P625-M000", false],
    ["LENS-SV-156-M100-M225", false],
    ["LENS-SV-156-M1000-M000", false],
    // Another index, or not a lens SKU.
    ["LENS-SV-174-M100-M000", false],
    ["KLR-RD-001", false],
    ["LENS-SV-156-M210-M000", false],
  ])("%s → %p", (sku, want) => {
    expect(isStockedSku(sku)).toBe(want);
  });
});

describe("lensNotStocked (spec 2.3.2)", () => {
  it("treats a lens type it cannot read as a data fault, and plano as needing no lens", () => {
    expect(lensNotStocked({ lens_type: "mystery", lens_index: 1.56, prescription: {} })).toBe(true);
    expect(lensNotStocked({ lens_type: "single_vision", lens_index: 1.56, prescription: "x" })).toBe(true);
    expect(lensNotStocked({ lens_type: "non_prescription", lens_index: 1.56, prescription: null })).toBe(false);
  });
  const rx = {
    sph_right: -2,
    sph_left: -2.25,
    cyl_right: -0.5,
    cyl_left: 0,
    axis_right: 90,
    axis_left: null,
    add_right: null,
    add_left: null,
    pd_right: 31,
    pd_left: 31,
  };
  const packet = (over: Record<string, unknown> = {}, rxOver: Record<string, unknown> = {}) => ({
    lens_type: "single_vision",
    lens_index: 1.56,
    prescription: { ...rx, ...rxOver },
    ...over,
  });

  it("is false when both eyes are stocked", () => {
    expect(lensNotStocked(packet())).toBe(false);
  });
  it("is true when one eye is off the list", () => {
    expect(lensNotStocked(packet({}, { sph_left: -9 }))).toBe(true);
  });
  it("is true when an eye has no SKU at all (a fault, an index not stocked, a progressive)", () => {
    expect(lensNotStocked(packet({}, { sph_right: -2.1 }))).toBe(true);
    expect(lensNotStocked(packet({ lens_index: 1.74 }))).toBe(true);
    expect(lensNotStocked(packet({ lens_type: "progressive_standard" }))).toBe(true);
  });
  it("is false for plano lenses and a packet with no prescription", () => {
    expect(lensNotStocked(packet({ lens_type: "non_prescription", prescription: null }))).toBe(false);
    expect(lensNotStocked(null)).toBe(false);
  });
});

describe("traceSlotOf (spec 2.5.1, 2.5.2.3)", () => {
  it.each([
    [{ edger_trace_slot: 12 }, 12],
    [{ edger_trace_slot: "12" }, 12],
    [{ edger_trace_slot: 500 }, 500],
    [{ edger_trace_slot: 501 }, null],
    [{ edger_trace_slot: 0 }, null],
    [{ edger_trace_slot: 1.5 }, null],
    [{ edger_trace_slot: "twelve" }, null],
    [{}, null],
    [null, null],
  ])("%p → %p", (meta, want) => {
    expect(traceSlotOf(meta, 500)).toBe(want);
  });

  it("takes the slot count from the setting, 500 without one", () => {
    expect(edgerSlotCount({})).toBe(500);
    expect(edgerSlotCount({ LMS_EDGER_SLOTS: "200" })).toBe(200);
    expect(edgerSlotCount({ LMS_EDGER_SLOTS: "x" })).toBe(500);
  });
});

describe("systemHoldKind (spec 2.5.5.1)", () => {
  it("holds for the lens first, then the frame", () => {
    expect(systemHoldKind({ lens_not_stocked: true, frame_traced: false })).toBe("lens_not_stocked");
    expect(systemHoldKind({ lens_not_stocked: false, frame_traced: false })).toBe("frame_not_traced");
    expect(systemHoldKind({ lens_not_stocked: false, frame_traced: true })).toBeNull();
  });
  it("records reasons with no prescription value", () => {
    expect(Object.values(HOLD_REASON).join(" ")).not.toMatch(/\d/);
  });
});
