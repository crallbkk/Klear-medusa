import { buildCard, dueLabel, MAX_CARD_SENDS, MAX_PRINT_ATTEMPTS, packetHash, REOFFER_AFTER_MS, REPRINT_STAGES } from "../card";
import { dueNow, heldBack, settles, staleReason } from "../print-queue";
import { MAX_CARD_SENDS_SQL, MAX_PRINT_ATTEMPTS_SQL, REOFFER_AFTER_MS_SQL, REPRINT_STAGES_SQL, type OpenCardRow } from "../service";

const RX = {
  sph_right: -2,
  sph_left: -2.25,
  cyl_right: 0.5,
  cyl_left: 0,
  axis_right: 90,
  axis_left: null,
  add_right: null,
  add_left: null,
  pd_right: 31,
  pd_left: 31.5,
};
const PACKET = {
  job_ref: "klear-order_01SECRET",
  klear_order_id: "order_01SECRET",
  frame_sku: "KL-FR-001",
  lens_type: "single_vision",
  lens_index: 1.56,
  coating_addons: ["blue_light"],
  prescription: RX,
  customer: { name: "Somchai Secret", phone: "0812345678", delivery_address: { line1: "99 Secret Rd" } },
  submitted_at: "2026-12-10T01:00:00.000Z",
};

describe("packetHash (spec 4.4)", () => {
  it("ignores submitted_at and key order, and changes with anything else", () => {
    const h = packetHash(PACKET);
    expect(packetHash({ ...PACKET, submitted_at: "2026-12-11T09:00:00.000Z" })).toBe(h);
    const reordered = Object.fromEntries(Object.entries(PACKET).reverse());
    expect(packetHash(reordered)).toBe(h);
    expect(packetHash({ ...PACKET, prescription: { ...RX, sph_left: -2.5 } })).not.toBe(h);
    expect(packetHash({ ...PACKET, prescription: null })).not.toBe(h);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("buildCard (spec 3.2)", () => {
  const now = new Date("2026-12-09T20:12:00Z"); // 03:12 on the 10th in Bangkok
  const card = buildCard({ jobId: "labjob_01ABCDEFGH12345678", kind: "auto", packet: PACKET, traceSlot: 17, frameName: "Round", now });

  it("shows the as-cut power in minus cylinder, R above L, and the lens per eye", () => {
    expect(card.rows.map((r) => r.eye)).toEqual(["R", "L"]);
    // +0.50 cyl at 90 transposes to -1.50 / -0.50 x 180.
    expect(card.rows[0]).toEqual({ eye: "R", sph: "-1.50", cyl: "-0.50", axis: "180", add: "", pd: "31.0" });
    expect(card.rows[1]).toEqual({ eye: "L", sph: "-2.25", cyl: "", axis: "", add: "", pd: "31.5" });
    expect(card.lenses[0].sku).toMatch(/^LENS-SV-156-/);
    expect(card.frame).toEqual({ sku: "KL-FR-001", name: "Round", trace_slot: 17 });
    expect(card.job_ref_short).toBe("lab-12345678");
    expect(card.printed_at_label).toBe("Printed 10 Dec 03:12");
    expect(card.replaces_earlier).toBe(false);
    expect(card.lens_line).toBe("Single vision, 1.56, blue light");
  });

  it("never carries the customer or the order", () => {
    const said = JSON.stringify(card);
    expect(said).not.toMatch(/Somchai|0812345678|Secret Rd|order_01SECRET|klear-order/);
  });

  it("puts the ADD in the sphere for readers and says so", () => {
    const readers = buildCard({
      jobId: "labjob_1",
      kind: "replacement",
      packet: { ...PACKET, lens_type: "readers", prescription: { ...RX, sph_right: 0, cyl_right: 0, axis_right: null, add_right: 2, add_left: 2 } },
      traceSlot: null,
      now,
    });
    expect(readers.rows[0]).toMatchObject({ sph: "+2.00", add: "(included)" });
    expect(readers.table_note).toBe("readers: SPH includes ADD");
    expect(readers.pd_label).toBe("near PD");
    expect(readers.replaces_earlier).toBe(true);
    expect(readers.frame.trace_slot).toBeNull();
  });

  it("formats the due time in Bangkok, and leaves it out when there is none", () => {
    expect(dueLabel("2026-12-12T07:05:00Z")).toBe("Due SAT 14:05");
    expect(dueLabel(null)).toBeNull();
    expect(card.due_label).toBeNull();
  });
});

const open = (over: Partial<OpenCardRow>): OpenCardRow => ({
  id: "labprint_1",
  lab_job_id: "labjob_1",
  kind: "auto",
  status: "waiting",
  packet_hash: packetHash(PACKET),
  attempts: 0,
  sends: 0,
  fetched_at: null,
  on_paper: false,
  created_at: new Date("2026-12-10T00:00:00Z"),
  stage: "ready",
  job_status: "queued",
  job_updated_at: new Date("2026-12-10T00:00:00Z"),
  rx_redacted_at: null,
  on_hold: false,
  cut_question_pending: false,
  packet_snapshot: PACKET,
  frame_product_id: "prod_1",
  ...over,
});

describe("which card is sent (spec 4.5)", () => {
  it("voids a card whose packet changed or was blanked, or whose job was cancelled", () => {
    expect(staleReason(open({}))).toBeNull();
    expect(staleReason(open({ packet_snapshot: { ...PACKET, prescription: { ...RX, pd_left: 30 } } }))).toBe("packet changed");
    // A rebuild that only moves submitted_at does not void a good card.
    expect(staleReason(open({ packet_snapshot: { ...PACKET, submitted_at: "2026-12-12T00:00:00Z" } }))).toBeNull();
    expect(staleReason(open({ rx_redacted_at: new Date() }))).toBe("prescription blanked");
    expect(staleReason(open({ stage: "cancelled" }))).toBe("job cancelled");
  });

  it("holds back, never voids, a card whose packet only failed to hand off or waits for a changed prescription", () => {
    for (const job_status of ["failed", "pending_rx"]) {
      for (const status of ["waiting", "fetched", "done"]) {
        expect(staleReason(open({ job_status, status }))).toBeNull();
        expect(heldBack(open({ job_status, status }))).toBe(true);
      }
    }
  });

  it("voids a printed card in the tray only for a changed packet", () => {
    expect(staleReason(open({ status: "done" }))).toBeNull();
    expect(staleReason(open({ status: "done", packet_snapshot: { ...PACKET, prescription: { ...RX, pd_left: 30 } } }))).toBe(
      "packet changed",
    );
  });

  it("voids an auto or replacement card once the job left ready, never a reprint or a warranty remake", () => {
    expect(staleReason(open({ stage: "edged" }))).toBe("job left ready");
    expect(staleReason(open({ kind: "replacement", stage: "printed" }))).toBe("job left ready");
    expect(staleReason(open({ kind: "reprint", stage: "edged" }))).toBeNull();
    expect(staleReason(open({ kind: "warranty_remake", stage: "printed" }))).toBeNull();
  });

  it("never sends a reprint or warranty card once the job is packed", () => {
    for (const stage of ["packed", "labelled", "delivered"]) {
      expect(staleReason(open({ kind: "reprint", stage, status: "fetched" }))).toBe("job left production");
      expect(staleReason(open({ kind: "warranty_remake", stage }))).toBe("job left production");
    }
    expect(staleReason(open({ kind: "reprint", stage: "qc_passed" }))).toBeNull();
  });

  it("closes a sent card as printed when its job moved on, and voids every other stale card", () => {
    expect(settles({ status: "fetched", on_paper: true }, "job left ready")).toBe(true);
    // Claimed but never sent (its print could not be recorded): not in any tray.
    expect(settles({ status: "fetched", on_paper: false }, "job left ready")).toBe(false);
    expect(settles({ status: "waiting", on_paper: false }, "job left ready")).toBe(false);
    expect(settles({ status: "failed", on_paper: false }, "job left ready")).toBe(false);
    // A re-offer failed, but the first send may have printed: still in the tray.
    expect(settles({ status: "failed", on_paper: true }, "job left ready")).toBe(true);
    expect(settles({ status: "fetched", on_paper: true }, "packet changed")).toBe(false);
    expect(settles({ status: "fetched", on_paper: true }, "job cancelled")).toBe(false);
  });

  it("holds a card back while the job is held or a question is open", () => {
    expect(heldBack(open({ on_hold: true }))).toBe(true);
    expect(heldBack(open({ cut_question_pending: true }))).toBe(true);
    expect(heldBack(open({}))).toBe(false);
  });

  it("sends a waiting card, re-offers a fetched one after 2 minutes, and a failed one up to 5 times", () => {
    const now = new Date("2026-12-10T00:10:00Z");
    const c = { sends: 0 };
    expect(dueNow({ ...c, status: "waiting", fetched_at: null, attempts: 0 }, now)).toBe(true);
    expect(dueNow({ ...c, status: "fetched", fetched_at: new Date("2026-12-10T00:09:00Z"), attempts: 0 }, now)).toBe(false);
    expect(dueNow({ ...c, status: "fetched", fetched_at: new Date("2026-12-10T00:08:00Z"), attempts: 0 }, now)).toBe(true);
    expect(dueNow({ ...c, status: "failed", fetched_at: now, attempts: 4 }, now)).toBe(true);
    expect(dueNow({ ...c, status: "failed", fetched_at: now, attempts: 5 }, now)).toBe(false);
    expect(dueNow({ ...c, status: "done", fetched_at: now, attempts: 0 }, now)).toBe(false);
    // Sent 10 times (the printer kept timing out): waits for a person.
    expect(dueNow({ status: "failed", fetched_at: now, attempts: 0, sends: MAX_CARD_SENDS }, now)).toBe(false);
  });
});

describe("the limits the SQL repeats", () => {
  it("match the rules' own", () => {
    expect(MAX_PRINT_ATTEMPTS_SQL).toBe(MAX_PRINT_ATTEMPTS);
    expect(REOFFER_AFTER_MS_SQL).toBe(REOFFER_AFTER_MS);
    expect(MAX_CARD_SENDS_SQL).toBe(MAX_CARD_SENDS);
    expect(REPRINT_STAGES_SQL).toBe(`(${[...REPRINT_STAGES].map((s) => `'${s}'`).join(", ")})`);
  });
});
