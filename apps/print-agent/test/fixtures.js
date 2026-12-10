export function sampleCard(overrides = {}) {
  return {
    job_id: "labjob_01JF3Z8Q4W2X5Y6Z7A8B9C0D1E",
    job_ref_short: "lab-9C0D1E7A",
    due_label: "Due SAT 14:05",
    kind: "auto",
    replaces_earlier: false,
    printed_at_label: "Printed 10 Dec 03:12",
    rows: [
      { eye: "R", sph: "-2.25", cyl: "-0.50", axis: "180", add: "", pd: "31.5" },
      { eye: "L", sph: "-1.75", cyl: "-0.75", axis: "175", add: "", pd: "32.0" },
    ],
    table_note: null,
    pd_label: "PD",
    lenses: [
      { eye: "R", sku: "LENS-SV-156-M0225", problem: null },
      { eye: "L", sku: "LENS-SV-156-M0175", problem: null },
    ],
    frame: { sku: "FR-AVA-BLK-52", name: "Ava Black 52", trace_slot: 17 },
    lens_line: "Single vision 1.56, blue light",
    ...overrides,
  };
}
