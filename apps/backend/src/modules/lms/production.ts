// Production rules for a lab job: which action is allowed from which stage,
// where it leads, and what it records (lens or frame usage, an outside lab's
// quote). Pure functions with no database access; `LmsModuleService.
// applyProductionAction` runs them inside one transaction under a row lock.
//
// `status` (queued / submitted / failed / ...) keeps its meaning: building and
// handing off the packet. `stage` is where the physical job is.

export const STAGES = [
  "ready",
  "printed",
  "lens_issued",
  "sent_to_lab",
  "received_from_lab",
  "edged",
  "mounted",
  "qc_passed",
  "qc_failed",
  "packed",
  "labelled",
  "delivered",
  "cancelled",
] as const;
export type Stage = (typeof STAGES)[number];

/** Stages before a shipping label exists. A cancel or a changed prescription
 *  is only possible here. */
const BEFORE_LABEL: ReadonlySet<Stage> = new Set([
  "ready",
  "printed",
  "lens_issued",
  "sent_to_lab",
  "received_from_lab",
  "edged",
  "mounted",
  "qc_passed",
  "qc_failed",
  "packed",
]);

/** Stages at which a lens from Klear's own shelf has been cut or fitted. */
const LENS_CUT: ReadonlySet<Stage> = new Set([
  "edged",
  "mounted",
  "qc_passed",
  "qc_failed",
  "packed",
]);

export const STAGE_ACTIONS = [
  "READY",
  "PRINTED",
  "LENS_ISSUED",
  "SENT_TO_LAB",
  "RECEIVED_FROM_LAB",
  "EDGED",
  "MOUNTED",
  "QC_PASSED",
  "QC_FAILED",
  "REMAKE_STARTED",
  "REWORK",
  "LENS_SPOILED",
  "PACKED",
  "LABELLED",
  "LABEL_CANCELLED",
  "DELIVERED",
  "RX_CHANGED",
  "CANCELLED",
] as const;
export const NOTE_ACTIONS = [
  "FRAME_DAMAGED",
  "LENS_RETURNED_UNUSED",
  "LENS_CUT_CONFIRMED",
  "HOLD",
  "RELEASE",
  "PACKET_VIEWED",
  "PACKET_PRINTED",
  "LAB_INVOICED",
  "LAB_QUOTE_WRITTEN_OFF",
  "NOTE",
  "CARD_DESTROYED",
] as const;
export const ACTIONS = [...STAGE_ACTIONS, ...NOTE_ACTIONS] as const;
export type ProductionAction = (typeof ACTIONS)[number];

/** Actions only the system may record (subscribers and the packet builder),
 *  never a person pressing a button. */
export const SYSTEM_ONLY_ACTIONS: ReadonlySet<ProductionAction> = new Set([
  "READY",
  "LABELLED",
  "LABEL_CANCELLED",
  "DELIVERED",
  "RX_CHANGED",
  "CANCELLED",
]);

/** Why a lens left the shelf. These are the reasons operations books against
 *  (design 10.4); `spoilage` is also used for a frame broken in the lab. */
export type UsageReason =
  | "order"
  | "spoilage_replacement"
  | "remake"
  | "spoilage"
  | "return_unused";

export type ProductionErrorCode =
  | "not_allowed" // the action is not valid from the job's current stage
  | "invalid_detail" // the action's details are missing or malformed
  | "conflict" // someone else changed the job; re-read and try again
  | "not_found"
  | "key_reused" // the idempotency key belongs to a different action
  // Writing off a lab quote (see `writeOffRefusal`):
  | "quote_not_found" // no such quote on this job
  | "quote_not_back" // the work has not come back from the lab
  | "quote_invoiced" // the lab's invoice is recorded
  | "quote_written_off"; // already written off

export class ProductionError extends Error {
  readonly code: ProductionErrorCode;
  constructor(code: ProductionErrorCode, message: string) {
    super(message);
    this.name = "ProductionError";
    this.code = code;
  }
}

/**
 * The kinds of hold only the system places (spec PHASE-1-SPEC.md 2.3.5,
 * 2.5), in precedence order: a job is held for the first that applies.
 * A person's hold has no kind.
 */
export const HOLD_KINDS = ["lens_not_stocked", "frame_not_traced"] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

/** `detail.kind` of a HOLD or RELEASE: undefined when absent, otherwise
 *  one of `HOLD_KINDS`. Who may send it is the writer's check (only the
 *  system); `decide` does not see the actor. */
export function holdKindOf(detail: Record<string, unknown>): HoldKind | undefined {
  const k = detail.kind;
  if (k === undefined) return undefined;
  if (typeof k !== "string" || !(HOLD_KINDS as readonly string[]).includes(k)) {
    throw new ProductionError("invalid_detail", `"kind" must be one of ${HOLD_KINDS.join(", ")}`);
  }
  return k as HoldKind;
}

/** An eye as the lab writes it. */
export const EYE_LETTERS = ["R", "L"] as const;
export type EyeLetter = (typeof EYE_LETTERS)[number];

/** One lens as it is issued: which eye it is for and the SKU scanned. */
export type LensPiece = { eye: EyeLetter; sku: string };

/** The part of a job the rules read. */
export type JobState = {
  stage: Stage | null;
  remake_count: number;
  on_hold: boolean;
  /** Which system hold the job is under; null (or absent) for a person's
   *  hold or none. */
  hold_kind?: HoldKind | null;
  cut_question_pending: boolean;
  /** The reason the next lens issue will be booked under. */
  next_issue_reason: UsageReason;
  /** The eyes the next issue replaces, after a spoiled lens or a remake.
   *  Null (or absent) is a first issue: both eyes (spec 6.5.2). */
  reissue_eyes?: EyeLetter[] | null;
};

/** The eyes a job at `printed` still needs a lens for. */
export function eyesToIssue(job: { reissue_eyes?: readonly string[] | null }): EyeLetter[] {
  const some = job.reissue_eyes;
  if (!some || some.length === 0) return [...EYE_LETTERS];
  return EYE_LETTERS.filter((e) => some.includes(e));
}

export type UsageLine = { sku: string; reason: UsageReason; qty: number; eye?: EyeLetter };

export type Effect = {
  /** Set when the action moves the job; absent for a note-type action. */
  to_stage?: Stage;
  patch: Partial<
    Pick<
      JobState,
      "remake_count" | "on_hold" | "cut_question_pending" | "next_issue_reason" | "reissue_eyes"
    > & { hold_reason: string | null; hold_kind: HoldKind | null }
  >;
  usage: UsageLine[];
  /** An outside lab's quote, opened by SENT_TO_LAB. */
  open_cost?: { vendor: string; quoted_satang: number; expected_on: string | null };
  /** RECEIVED_FROM_LAB: the open quote's work has come back. */
  receive_cost?: true;
  /** LAB_INVOICED: the amount on the lab's invoice for this job, and the
   *  quote it is for when the person said which. */
  invoice_cost?: { invoiced_satang: number; lab_cost_id?: string };
  /** LAB_QUOTE_WRITTEN_OFF: the quote the lab will never invoice, and why.
   *  The reason is stored on the quote only, never on the event: staff may
   *  type a customer's name into it. */
  write_off_cost?: { lab_cost_id: string; reason: string };
  /** LENS_ISSUED: the lenses scanned. The service checks they are this
   *  job's lenses, one for each eye to issue; the rules cannot see the
   *  packet. */
  issue_lenses?: LensPiece[];
  /** LENS_RETURNED_UNUSED: the eyes whose lens goes back on the shelf. The
   *  service checks each was in the job's latest issue; the rules cannot
   *  see earlier events. */
  return_eyes?: EyeLetter[];
  /** CANCELLED: the packet's `status` is set to cancelled with the stage. */
  cancel_status?: true;
  /** RX_CHANGED: the stored packet is for the old prescription. The job's
   *  `status` goes to `pending_rx` until a rebuild stores the new packet,
   *  so nobody can print from the old one in between. */
  packet_outdated?: true;
  /** What is stored on the event. Never a prescription value. */
  detail: Record<string, unknown>;
};

// Lens and frame SKUs as printed on the envelope or the frame bag. Same
// pattern as Klear Operations' stock items, so a usage row can never carry a
// string the stock ledger would refuse. Also checks the SKUs of the lens
// snapshot Operations sends (`api/ops-sync/lens-stock.ts`).
export const SKU =/^[A-Z0-9][A-Z0-9._+\-]{1,63}$/;

function text(detail: Record<string, unknown>, key: string, max = 500): string {
  const v = detail[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new ProductionError("invalid_detail", `"${key}" is required`);
  }
  // Measured as stored: white space around the text does not count.
  const trimmed = v.trim();
  if (trimmed.length > max) {
    throw new ProductionError("invalid_detail", `"${key}" is longer than ${max} characters`);
  }
  return trimmed;
}

/** A lab quote's id from `detail`, or null when the key is absent. */
function quoteId(detail: Record<string, unknown>, required: boolean): string | null {
  const id = detail.lab_cost_id;
  if (id === undefined && !required) return null;
  if (typeof id !== "string" || !LAB_COST_ID.test(id)) {
    throw new ProductionError("invalid_detail", `"lab_cost_id" must name one of this job's lab quotes`);
  }
  return id;
}

function sku(value: unknown, what: string): string {
  if (typeof value !== "string" || !SKU.test(value)) {
    throw new ProductionError(
      "invalid_detail",
      `${what} must be a SKU as printed on the label (capitals, digits, . _ + -)`,
    );
  }
  return value;
}

function satang(detail: Record<string, unknown>, key: string): number {
  const v = detail[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 2_000_000_000) {
    throw new ProductionError(
      "invalid_detail",
      `"${key}" must be a whole number of satang, zero or more`,
    );
  }
  return v;
}

function dateOrNull(detail: Record<string, unknown>, key: string): string | null {
  const v = detail[key];
  if (v === undefined || v === null || v === "") return null;
  // Round-trip, because Date.parse accepts 31 February and rolls it over.
  const ok =
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
    new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if (!ok) {
    throw new ProductionError("invalid_detail", `"${key}" must be a real date, YYYY-MM-DD`);
  }
  return v as string;
}

/** The longest reason a write-off takes. */
export const WRITE_OFF_REASON_MAX = 300;

/** A lab quote's id, as `generateEntityId` makes it. */
const LAB_COST_ID = /^labcost_[A-Za-z0-9]{1,64}$/;

/** The part of a lab quote (`lab_cost`) the rules read. */
export type QuoteState = {
  received_at: Date | string | null;
  invoiced_satang: number | null;
  written_off_at: Date | string | null;
};

/**
 * Where an outside lab's quote stands:
 *   sent               the work is at the lab
 *   back_not_invoiced  the work came back; the lab's invoice is awaited
 *   written_off        came back, and the lab will never invoice it
 *   invoiced           the invoice is recorded (also one entered before the
 *                      work was marked back, and one that came after a
 *                      write-off: the invoice reverses it)
 */
export function quoteState(q: QuoteState): "sent" | "back_not_invoiced" | "written_off" | "invoiced" {
  if (q.invoiced_satang !== null && q.invoiced_satang !== undefined) return "invoiced";
  if (!q.received_at) return "sent";
  return q.written_off_at ? "written_off" : "back_not_invoiced";
}

/**
 * Why a quote cannot be written off, or null when it can. Only a quote
 * that is back and not invoiced can. The writer asks this of the quote it
 * has read under the job's lock; the job screen asks it of each quote it
 * shows, so it offers the step exactly when the writer takes it.
 */
export function writeOffRefusal(q: QuoteState): ProductionError | null {
  switch (quoteState(q)) {
    case "back_not_invoiced":
      return null;
    case "sent":
      return new ProductionError("quote_not_back", "the work on this quote has not come back from the lab");
    case "invoiced":
      return new ProductionError("quote_invoiced", "the lab's invoice for this quote is already recorded");
    case "written_off":
      return new ProductionError("quote_written_off", "this quote is already written off");
  }
}

function refuse(action: ProductionAction, job: JobState): never {
  throw new ProductionError(
    "not_allowed",
    `${action} is not possible while the job is ${job.stage ?? "not ready"}`,
  );
}

function need(job: JobState, action: ProductionAction, ...from: Stage[]): void {
  if (job.stage === null || !from.includes(job.stage)) refuse(action, job);
}

/** While nobody has said whether the issued lens was cut, the job does not
 *  go back into production: a second issue would make "which lens is going
 *  back" unanswerable (design 10.2 rule 2). */
function needQuestionAnswered(job: JobState, action: ProductionAction): void {
  if (job.cut_question_pending) {
    throw new ProductionError(
      "not_allowed",
      `${action} must wait: first say whether the lens already issued was cut`,
    );
  }
}

function isEye(v: unknown): v is EyeLetter {
  return typeof v === "string" && (EYE_LETTERS as readonly string[]).includes(v);
}

/** `detail.eyes`: "R", "L" or both, no eye twice; always given R first. */
export function eyeList(detail: Record<string, unknown>): EyeLetter[] {
  const eyes = detail.eyes;
  if (
    !Array.isArray(eyes) ||
    eyes.length < 1 ||
    eyes.length > 2 ||
    !eyes.every(isEye) ||
    new Set(eyes).size !== eyes.length
  ) {
    throw new ProductionError("invalid_detail", `"eyes" must name the eye or eyes: "R", "L" or both`);
  }
  return EYE_LETTERS.filter((e) => eyes.includes(e));
}

/** `detail.lenses` of an issue: one `{ eye, sku }` per eye, no eye twice.
 *  Only those two fields are kept. */
function pieceList(detail: Record<string, unknown>): LensPiece[] {
  const lenses = detail.lenses;
  const bad = (): never => {
    throw new ProductionError(
      "invalid_detail",
      `"lenses" must list one { eye, sku } for each lens, one or two, no eye twice`,
    );
  };
  if (!Array.isArray(lenses) || lenses.length < 1 || lenses.length > 2) return bad();
  const pieces = lenses.map((l): LensPiece => {
    if (!l || typeof l !== "object" || Array.isArray(l)) return bad();
    const { eye, sku: s } = l as { eye?: unknown; sku?: unknown };
    if (!isEye(eye)) return bad();
    return { eye, sku: sku(s, `the ${eye} lens`) };
  });
  if (new Set(pieces.map((p) => p.eye)).size !== pieces.length) return bad();
  return EYE_LETTERS.flatMap((e) => pieces.filter((p) => p.eye === e));
}

/**
 * Decide what an action does to a job, or throw a `ProductionError` saying
 * why it cannot be done. Reads nothing but its arguments.
 */
export function decide(
  job: JobState,
  action: ProductionAction,
  detail: Record<string, unknown> = {},
): Effect {
  const none: Effect = { patch: {}, usage: [], detail: {} };

  // On hold means stop: nothing a person does moves the job until it is
  // released. What the order itself does (a label, a delivery, a cancel, a
  // changed prescription) is a fact and is recorded all the same, and so
  // are notes, a broken frame and a lab's invoice.
  if (
    job.on_hold &&
    (STAGE_ACTIONS as readonly string[]).includes(action) &&
    !SYSTEM_ONLY_ACTIONS.has(action)
  ) {
    throw new ProductionError("not_allowed", `${action} must wait: the job is on hold; release it first`);
  }

  switch (action) {
    case "READY":
      if (job.stage !== null) refuse(action, job);
      return { ...none, to_stage: "ready" };

    case "PRINTED":
      need(job, action, "ready");
      needQuestionAnswered(job, action);
      return { ...none, to_stage: "printed" };

    case "LENS_ISSUED": {
      need(job, action, "printed");
      needQuestionAnswered(job, action);
      const pieces = pieceList(detail);
      return {
        ...none,
        to_stage: "lens_issued",
        patch: { reissue_eyes: null },
        issue_lenses: pieces,
        usage: pieces.map((p) => ({ sku: p.sku, reason: job.next_issue_reason, qty: -1, eye: p.eye })),
        detail: { lenses: pieces, reason: job.next_issue_reason },
      };
    }

    case "SENT_TO_LAB": {
      need(job, action, "printed");
      needQuestionAnswered(job, action);
      // The outside lab makes both lenses. A good in-house lens still in
      // the tray must not go out with the job (spec 6.5.2.1).
      if (eyesToIssue(job).length < EYE_LETTERS.length) {
        throw new ProductionError(
          "not_allowed",
          "SENT_TO_LAB is not possible while one lens is still in the tray",
        );
      }
      // One spelling per lab: inner runs of white space collapsed. Totals
      // are grouped without regard to case as well (see the release).
      const vendor = text(detail, "vendor", 120).replace(/\s+/g, " ");
      const quoted_satang = satang(detail, "quoted_satang");
      const expected_on = dateOrNull(detail, "expected_on");
      return {
        ...none,
        to_stage: "sent_to_lab",
        patch: { reissue_eyes: null },
        open_cost: { vendor, quoted_satang, expected_on },
        detail: { vendor, quoted_satang, expected_on },
      };
    }

    case "RECEIVED_FROM_LAB":
      need(job, action, "sent_to_lab");
      return { ...none, to_stage: "received_from_lab", receive_cost: true };

    case "EDGED":
      need(job, action, "lens_issued");
      return { ...none, to_stage: "edged" };

    case "MOUNTED":
      need(job, action, "edged", "received_from_lab");
      return { ...none, to_stage: "mounted" };

    case "QC_PASSED":
      need(job, action, "mounted");
      return { ...none, to_stage: "qc_passed" };

    case "QC_FAILED":
      need(job, action, "mounted");
      return { ...none, to_stage: "qc_failed", detail: { reason: text(detail, "reason") } };

    case "REMAKE_STARTED": {
      need(job, action, "qc_failed", "labelled", "delivered");
      const cause = text(detail, "cause");
      const eyes = eyeList(detail);
      // After a QC failure the replacement lens is production spoilage. After
      // the customer has the glasses it is a warranty remake.
      const warranty = job.stage !== "qc_failed";
      return {
        ...none,
        to_stage: "printed",
        patch: {
          remake_count: job.remake_count + 1,
          next_issue_reason: warranty ? "remake" : "spoilage_replacement",
          reissue_eyes: eyes,
        },
        detail: { cause, warranty, eyes },
      };
    }

    case "REWORK":
      need(job, action, "qc_failed");
      return { ...none, to_stage: "edged" };

    case "LENS_SPOILED": {
      need(job, action, "lens_issued", "edged", "mounted");
      const reason = text(detail, "reason");
      const eyes = eyeList(detail);
      return {
        ...none,
        to_stage: "printed",
        patch: { next_issue_reason: "spoilage_replacement", reissue_eyes: eyes },
        detail: { reason, eyes },
      };
    }

    case "PACKED":
      need(job, action, "qc_passed");
      return { ...none, to_stage: "packed" };

    case "LABELLED":
      need(job, action, "packed");
      return { ...none, to_stage: "labelled" };

    case "LABEL_CANCELLED":
      // The label was cancelled in Medusa before the carrier took the
      // parcel: the boxed glasses are waiting for a label again. (Not in the
      // design's table, which has no way back from `labelled`; without it a
      // re-booked label could never be recorded.)
      need(job, action, "labelled");
      return { ...none, to_stage: "packed" };

    case "DELIVERED":
      need(job, action, "labelled");
      return { ...none, to_stage: "delivered" };

    case "RX_CHANGED": {
      if (job.stage === null || !BEFORE_LABEL.has(job.stage)) refuse(action, job);
      // Both eyes are issued again: a lens kept from the old prescription
      // is wrong too (spec 6.5.2.1).
      const patch: Effect["patch"] = { reissue_eyes: null };
      // A lens issued and maybe not yet cut: someone must say which, and
      // the answer decides how the next pair is booked (LENS_CUT_CONFIRMED:
      // a remake. LENS_RETURNED_UNUSED: nothing was lost, so no change).
      if (job.stage === "lens_issued") patch.cut_question_pending = true;
      // A lens already cut for the old prescription is lost; the next issue
      // is a remake.
      // So is the lens in the tray of a job waiting for its other lens.
      if (LENS_CUT.has(job.stage) || (job.stage === "printed" && job.reissue_eyes?.length)) {
        patch.next_issue_reason = "remake";
      }
      return { ...none, to_stage: "ready", patch, packet_outdated: true };
    }

    case "CANCELLED": {
      if (job.stage !== null && !BEFORE_LABEL.has(job.stage)) refuse(action, job);
      const patch: Effect["patch"] = {
        on_hold: false,
        hold_reason: null,
        hold_kind: null,
        reissue_eyes: null,
      };
      if (job.stage === "lens_issued") patch.cut_question_pending = true;
      return { ...none, to_stage: "cancelled", patch, cancel_status: true };
    }

    case "FRAME_DAMAGED": {
      if (job.stage === null || job.stage === "cancelled" || job.stage === "delivered") {
        refuse(action, job);
      }
      const s = sku(detail.sku, `"sku"`);
      return {
        ...none,
        usage: [{ sku: s, reason: "spoilage", qty: -1 }],
        detail: { sku: s, reason: text(detail, "reason") },
      };
    }

    case "LENS_RETURNED_UNUSED":
      if (!job.cut_question_pending) {
        throw new ProductionError(
          "not_allowed",
          "a lens can only be returned unused while the cut-or-uncut question is open",
        );
      }
      {
        const eyes = eyeList(detail);
        return {
          ...none,
          patch: { cut_question_pending: false },
          return_eyes: eyes,
          detail: { eyes },
        };
      }

    case "LENS_CUT_CONFIRMED":
      if (!job.cut_question_pending) {
        throw new ProductionError("not_allowed", "there is no cut-or-uncut question open on this job");
      }
      // The lens is lost. If the job goes on (a changed prescription), the
      // pair issued next is a remake; a cancelled job issues nothing more.
      return {
        ...none,
        patch:
          job.stage === "cancelled"
            ? { cut_question_pending: false, reissue_eyes: null }
            : { cut_question_pending: false, next_issue_reason: "remake", reissue_eyes: null },
      };

    case "HOLD": {
      if (job.stage === null || job.stage === "cancelled" || job.stage === "delivered") {
        refuse(action, job);
      }
      const kind = holdKindOf(detail);
      const reason = text(detail, "reason");
      if (job.on_hold) {
        // A system hold whose cause changed swaps its kind in one write, so
        // the job is never at `ready` unheld in between (spec 2.5.5.2). Only
        // a system hold is swapped: a person's hold (no kind) is never
        // turned into a system hold.
        const current = job.hold_kind ?? null;
        if (kind !== undefined && current !== null && kind !== current) {
          return {
            ...none,
            patch: { hold_reason: reason, hold_kind: kind },
            detail: { reason, kind, swapped_from: current },
          };
        }
        throw new ProductionError("not_allowed", "the job is already on hold");
      }
      return {
        ...none,
        patch: { on_hold: true, hold_reason: reason, hold_kind: kind ?? null },
        detail: kind === undefined ? { reason } : { reason, kind },
      };
    }

    case "RELEASE": {
      if (!job.on_hold) throw new ProductionError("not_allowed", "the job is not on hold");
      // A system release names the hold it is lifting, and lifts only that
      // one: a person's hold placed meanwhile stays (spec 2.5.5.3).
      const kind = holdKindOf(detail);
      if (kind !== undefined && kind !== (job.hold_kind ?? null)) {
        throw new ProductionError("not_allowed", "the job is not under that hold");
      }
      return {
        ...none,
        patch: { on_hold: false, hold_reason: null, hold_kind: null },
        detail: kind === undefined ? {} : { kind },
      };
    }

    case "PACKET_VIEWED":
    case "PACKET_PRINTED":
      return none;

    case "LAB_INVOICED": {
      const invoiced_satang = satang(detail, "invoiced_satang");
      // Optional: with several quotes open the person says which one the
      // invoice is for; without it the writer chooses (see the service).
      const id = quoteId(detail, false);
      return id
        ? {
            ...none,
            invoice_cost: { invoiced_satang, lab_cost_id: id },
            detail: { invoiced_satang, lab_cost_id: id },
          }
        : { ...none, invoice_cost: { invoiced_satang }, detail: { invoiced_satang } };
    }

    case "LAB_QUOTE_WRITTEN_OFF": {
      // Whether the quote can be written off is the quote's state
      // (`writeOffRefusal`), read by the writer under the lock. A job's
      // stage does not decide it: a cancelled job's lab work can come back
      // and never be billed. A job never put into production has no quote.
      if (job.stage === null) refuse(action, job);
      const id = quoteId(detail, true) as string;
      const reason = text(detail, "reason", WRITE_OFF_REASON_MAX);
      return { ...none, write_off_cost: { lab_cost_id: id, reason }, detail: { lab_cost_id: id } };
    }

    case "NOTE":
      return { ...none, detail: { text: text(detail, "text", 2000) } };

    // A person confirms a job card was shredded (spec 3.3): a printed card
    // of a cancelled job, the old card of a changed prescription, or a
    // voided card that may have printed. At any stage, cancelled included:
    // the card is paper in the lab whatever happened to the job. No detail.
    case "CARD_DESTROYED":
      return none;
  }
}

// Details that pass every action's own checks. Used only to ask `decide`
// whether the STAGE allows an action; nothing here is ever stored.
const SAMPLE_DETAIL: Partial<Record<ProductionAction, Record<string, unknown>>> = {
  LENS_ISSUED: { lenses: [{ eye: "R", sku: "SAMPLE" }] },
  SENT_TO_LAB: { vendor: "sample", quoted_satang: 0 },
  QC_FAILED: { reason: "sample" },
  REMAKE_STARTED: { cause: "sample", eyes: ["R"] },
  LENS_SPOILED: { reason: "sample", eyes: ["R"] },
  FRAME_DAMAGED: { sku: "SAMPLE", reason: "sample" },
  LENS_RETURNED_UNUSED: { eyes: ["R"] },
  HOLD: { reason: "sample" },
  LAB_INVOICED: { invoiced_satang: 0 },
  LAB_QUOTE_WRITTEN_OFF: { lab_cost_id: "labcost_SAMPLE", reason: "sample" },
  NOTE: { text: "sample" },
};

/**
 * The actions a person could record on a job as it stands: the buttons the
 * job screen shows. Asked of `decide` itself, so the screen can never offer
 * what the rules refuse or hide what they allow. System actions and packet
 * looks are not buttons and are never in the list.
 */
export function offeredActions(job: JobState & PacketState): ProductionAction[] {
  return ACTIONS.filter((action) => {
    if (SYSTEM_ONLY_ACTIONS.has(action)) return false;
    if (action === "PACKET_VIEWED" || action === "PACKET_PRINTED") return false;
    // Offered by the screen only when the board says a card needs shredding.
    if (action === "CARD_DESTROYED") return false;
    return wouldAccept(job, action);
  });
}

/** The part of a job's packet the rules below read. */
export type PacketState = {
  status: string;
  rx_redacted_at?: Date | string | null;
};

/**
 * Why the state of a job's PACKET forbids an action, or null. `decide`
 * knows where the physical job is; this knows whether there is a packet to
 * work from. The writer checks both, and so does anything that says what a
 * job offers.
 */
export function packetForbids(
  job: PacketState & { stage: Stage | null },
  action: ProductionAction,
): string | null {
  // READY and PRINTED need a built packet. A job can be at `ready` with
  // its packet un-built again (a retry whose rebuild now waits for a
  // prescription); the lab must not start on it, and while it stays at
  // `ready` it can still be rebuilt. LENS_ISSUED checks the lenses against
  // the packet, so it needs one the lab may be shown (spec 6.5.4.3).
  if (
    (action === "READY" || action === "PRINTED" || action === "LENS_ISSUED") &&
    job.status !== "queued" &&
    job.status !== "submitting" &&
    job.status !== "submitted"
  ) {
    return `a job whose packet is ${job.status} is not ready for production`;
  }
  // Nor can the lab print from a packet whose prescription was removed (the
  // packet route refuses to show it). A rebuild puts it back.
  if ((action === "PRINTED" || action === "LENS_ISSUED") && job.rx_redacted_at) {
    return "the prescription was removed from this job; rebuild the packet first";
  }
  // A changed prescription replaces the packet. One a lab provider has,
  // or is being given, cannot be replaced, so the job cannot go back.
  if (
    action === "RX_CHANGED" &&
    job.status !== "queued" &&
    job.status !== "failed" &&
    job.status !== "pending_rx"
  ) {
    return `the packet of this job is ${job.status}; its prescription cannot be changed here`;
  }
  // A warranty remake needs the prescription back in the packet first
  // (it is blanked some time after delivery). The caller rebuilds it.
  if (action === "REMAKE_STARTED" && job.rx_redacted_at && job.stage !== "qc_failed") {
    return "the prescription was removed from this job after delivery; rebuild the packet before starting a remake";
  }
  return null;
}

/** Would the writer accept this action on the job as it stands, given good
 *  details? True for system actions too; who may record it is not asked.
 *  (Five things only the database knows are not asked either: whether a
 *  lab quote is waiting for an invoice, whether a quote can be written off
 *  (`writeOffRefusal`), which lenses were issued, whether the lenses
 *  scanned are this job's (`lensPiecesRefusal`), and whether a card has
 *  printed for the job's packet (PRINTED needs one: `hasPrintedCard`).) */
export function wouldAccept(job: JobState & PacketState, action: ProductionAction): boolean {
  if (packetForbids(job, action) !== null) return false;
  try {
    decide(job, action, SAMPLE_DETAIL[action] ?? {});
    return true;
  } catch (err) {
    if (err instanceof ProductionError && err.code === "not_allowed") return false;
    throw err;
  }
}

/** The Bangkok calendar date of an instant. Bangkok is UTC+7 with no
 *  daylight saving. */
export function bangkokDate(at: Date): string {
  return new Date(at.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}
