import { model } from "@medusajs/framework/utils";

/**
 * `lab_print_agent`: when the print agent last asked for cards (spec
 * PHASE-1-SPEC.md 4.7.2), so every lab screen can say "The card printer
 * has been offline since 03:12." One row, id `agent`. Nothing else.
 */
const LabPrintAgent = model.define("lab_print_agent", {
  id: model.text().primaryKey(),
  last_poll_at: model.dateTime(),
});

export default LabPrintAgent;
