import { model } from "@medusajs/framework/utils";

/**
 * `lab_print`: one job card queued for the print agent (spec
 * PHASE-1-SPEC.md 3, 4, 8.2).
 *
 * No card content and no SKU is stored here: the card is built from the
 * job's packet when the agent fetches it, so the prescription stays only
 * where the retention job already blanks it. `packet_hash` is a one-way
 * SHA-256 of the whole stored packet (less `submitted_at`), so a card is
 * bound to the packet it was made from: when the packet changes, by any
 * path, the card no longer matches and is voided.
 *
 * At most one live card (`waiting` or `fetched`) per job and kind, by a
 * partial unique index, so two polls at once cannot queue two.
 */
const LabPrint = model
  .define("lab_print", {
    id: model.id({ prefix: "labprint" }).primaryKey(),
    lab_job_id: model.text(),
    // auto | replacement | warranty_remake | reprint
    kind: model.text(),
    // lost | damaged, for a reprint only
    reprint_reason: model.text().nullable(),
    // waiting | fetched | done | failed | void
    status: model.text().default("waiting"),
    packet_hash: model.text(),
    // Failures that count toward the 5 (spec 4.5.5): code `other` only. A
    // printer offline or out of paper is not the card's fault; the agent
    // does not ask for cards while its printer is down.
    attempts: model.number().default(0),
    // Times the card was sent, and times the agent said a send did not
    // print: it may be on paper while sends > failures.
    sends: model.number().default(0),
    failures: model.number().default(0),
    fetched_at: model.dateTime().nullable(),
    done_at: model.dateTime().nullable(),
    voided_at: model.dateTime().nullable(),
    // paper_out | offline | other
    failure_code: model.text().nullable(),
    // Might this card exist on paper? Set when it is sent, cleared when the
    // agent says it did not print. What "find and shred" and "replace" go
    // by: never a card that never left the server or failed to print.
    on_paper: model.boolean().default(false),
    // The person who asked for a reprint (an admin user id); null for a
    // card queued by the system.
    requested_by: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_lab_print_lab_job_id", on: ["lab_job_id"] },
    {
      name: "UQ_lab_print_live_job_kind",
      on: ["lab_job_id", "kind"],
      unique: true,
      where: "status IN ('waiting', 'fetched')",
    },
  ]);

export default LabPrint;
