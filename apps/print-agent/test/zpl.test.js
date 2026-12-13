import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCard, clean, barcodeData, traceSlotLabel, CardError } from "../src/zpl.js";
import { sampleCard } from "./fixtures.js";

test("frame and size: UTF-8, 812 x 1218 dots, one label", () => {
  const zpl = renderCard(sampleCard());
  assert.match(zpl, /^\^XA/);
  assert.match(zpl, /\^XZ\n$/);
  assert.ok(zpl.includes("^CI28"));
  assert.ok(zpl.includes("^PW812"));
  assert.ok(zpl.includes("^LL1218"));
});

test("job id is a Code 128 barcode, job ref is text", () => {
  const card = sampleCard();
  const zpl = renderCard(card);
  assert.match(zpl, new RegExp(`\\^BCN,\\d+,N,N,N,A\\^FD${card.job_id}\\^FS`));
  assert.ok(zpl.includes(`^FD${card.job_ref_short}^FS`));
  // a 33-character labjob id still fits the label width at 2-dot modules
  const m = zpl.match(/\^BY(\d),3,\d+\^FO(\d+),\d+\^BCN/);
  assert.equal(m[1], "2");
  assert.ok(Number(m[2]) + (33 * 11 + 35) * 2 <= 812);
});

test("R row is printed before L row, even when sent L first", () => {
  const base = sampleCard();
  for (const rows of [base.rows, [...base.rows].reverse()]) {
    const zpl = renderCard(sampleCard({ rows }));
    const r = zpl.indexOf("^FD-2.25^FS");
    const l = zpl.indexOf("^FD-1.75^FS");
    assert.ok(r > 0 && l > 0 && r < l, "R row before L row");
  }
});

test("table has the column headers and the given pd_label", () => {
  const zpl = renderCard(sampleCard({ pd_label: "near PD", table_note: "readers: SPH includes ADD" }));
  for (const h of ["SPH", "CYL", "AXIS", "ADD", "near PD"]) assert.ok(zpl.includes(`^FD${h}^FS`), h);
  assert.ok(zpl.includes("^FDreaders: SPH includes ADD^FS"));
});

test("lens SKUs are text and barcodes; a null SKU prints the problem", () => {
  const zpl = renderCard(sampleCard());
  assert.ok(zpl.includes("^FDLENS-SV-156-M0225^FS"));
  assert.ok(zpl.includes("R lens  LENS-SV-156-M0225"));
  const z2 = renderCard(
    sampleCard({
      lenses: [
        { eye: "R", sku: null, problem: "Not stocked" },
        { eye: "L", sku: "LENS-SV-156-M0175", problem: null },
      ],
    }),
  );
  assert.ok(z2.includes("R lens  Not stocked"));
  assert.equal((z2.match(/\^BCN/g) || []).length, 2); // job id + L lens
});

test("trace slot is zero-padded to 3 digits; null prints NO TRACE SLOT", () => {
  assert.ok(renderCard(sampleCard()).includes("^FDTrace #017^FS"));
  assert.equal(traceSlotLabel(5), "Trace #005");
  assert.equal(traceSlotLabel(123), "Trace #123");
  const zpl = renderCard(sampleCard({ frame: { sku: null, name: null, trace_slot: null } }));
  assert.ok(zpl.includes("^FDNO TRACE SLOT^FS"));
  assert.ok(!zpl.includes("Trace #"));
});

test("REPLACES EARLIER CARD only when replaces_earlier is true", () => {
  assert.ok(!renderCard(sampleCard()).includes("REPLACES EARLIER CARD"));
  const zpl = renderCard(sampleCard({ kind: "replacement", replaces_earlier: true }));
  const hits = zpl.match(/REPLACES EARLIER CARD/g) || [];
  assert.equal(hits.length, 2); // prominent near the top and in the small print
  assert.ok(zpl.indexOf("REPLACES EARLIER CARD") < zpl.indexOf("^FDSPH^FS"), "near the top");
});

test("null due_label omits the line", () => {
  assert.ok(renderCard(sampleCard()).includes("^FDDue SAT 14:05^FS"));
  const zpl = renderCard(sampleCard({ due_label: null }));
  assert.ok(!zpl.includes("Due"));
});

test("^ and ~ and control characters are stripped from every field", () => {
  const evil = "x^XZ^XA~JA\r\n^FDpwn";
  const card = sampleCard({
    job_id: "labjob_01JF^XZ",
    job_ref_short: evil,
    due_label: evil,
    printed_at_label: evil,
    table_note: evil,
    pd_label: evil,
    lens_line: evil,
    rows: [{ eye: "R", sph: evil, cyl: evil, axis: evil, add: evil, pd: evil }],
    lenses: [
      { eye: "R", sku: evil, problem: null },
      { eye: "L", sku: null, problem: evil },
    ],
    frame: { sku: evil, name: evil, trace_slot: 1 },
  });
  const zpl = renderCard(card);
  // Every ^FD...^FS payload must be free of command characters.
  const payloads = [...zpl.matchAll(/\^FD(.*?)\^FS/gs)].map((m) => m[1]);
  assert.ok(payloads.length > 10);
  for (const p of payloads) {
    assert.ok(!/[\^~\r\n]/.test(p), `payload clean: ${JSON.stringify(p)}`);
  }
  // Exactly one label start and end: nothing injected.
  assert.equal((zpl.match(/\^XA/g) || []).length, 1);
  assert.equal((zpl.match(/\^XZ/g) || []).length, 1);
  assert.ok(!zpl.includes("~JA"));
  assert.equal(clean("a^b~c\u0000d\u001be"), "abcde");
  assert.equal(barcodeData("A>BéC"), "ABC");
});

test("malformed cards throw CardError (reported as failed, not printed)", () => {
  assert.throws(() => renderCard(null), CardError);
  assert.throws(() => renderCard(sampleCard({ job_id: "" })), CardError);
  assert.throws(() => renderCard(sampleCard({ rows: undefined })), CardError);
  assert.throws(() => renderCard(sampleCard({ frame: { sku: null, name: null, trace_slot: 1.5 } })), CardError);
  assert.throws(() => renderCard(sampleCard({ lens_line: { x: 1 } })), CardError);
});

test("UTF-8 text passes through", () => {
  const zpl = renderCard(sampleCard({ lens_line: "Progressive 1.60 — ไทย" }));
  assert.ok(zpl.includes("Progressive 1.60 — ไทย"));
});
