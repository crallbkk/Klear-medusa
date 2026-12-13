// Pure: Card -> ZPL string. Renders exactly what the backend sends; computes
// no optics. 4 x 6 inch label at 203 dpi: 812 x 1218 dots. Black only.

export const LABEL_WIDTH = 812;
export const LABEL_LENGTH = 1218;
const MARGIN = 20;
const CONTENT_WIDTH = LABEL_WIDTH - 2 * MARGIN;

export class CardError extends Error {
  constructor(message) {
    super(message);
    this.name = "CardError";
  }
}

/**
 * Make a string safe inside a ZPL ^FD field: drop the command prefixes
 * (^ and ~) and every control character, so a field can never end itself
 * and start a command. Newlines are dropped too (fields are single-line).
 */
export function clean(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\^~\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * Data for a Code 128 barcode: printable ASCII only, and no ">" (ZPL uses
 * ">" as the escape for Code 128 subset/function codes inside ^BC data).
 */
export function barcodeData(value) {
  return clean(value).replace(/[^\x20-\x7e]/g, "").replace(/>/g, "");
}

function truncate(s, max) {
  return s.length > max ? s.slice(0, Math.max(0, max)) : s;
}

// Font 0 (scalable) averages roughly 0.55 x height per character for
// mixed-case text. Used to keep a field on one line.
const CHAR_RATIO = 0.55;
function maxChars(width, height) {
  return Math.max(1, Math.floor(width / (height * CHAR_RATIO)));
}

// A field that does not fit is first shrunk (down to half its size, never
// below 18 dots) and only then cut, so long text is never silently lost
// while it can still be read.
function text(x, y, height, value, opts = {}) {
  const width = opts.width ?? LABEL_WIDTH - x - MARGIN;
  const raw = clean(value);
  const minH = Math.max(18, Math.floor(height / 2));
  const h = Math.max(minH, Math.min(height, Math.floor(width / (Math.max(1, raw.length) * CHAR_RATIO))));
  const s = truncate(raw, maxChars(width, h));
  const block = opts.center ? `^FB${width},1,0,C,0` : "";
  const reverse = opts.reverse ? "^FR" : "";
  return `^FO${x},${y}${reverse}^A0N,${h},${h}${block}^FD${s}^FS`;
}

// Largest font height (<= max) that fits `value` into `width` on one line.
function fitHeight(value, width, max) {
  const len = Math.max(1, clean(value).length);
  return Math.max(18, Math.min(max, Math.floor(width / (len * CHAR_RATIO))));
}

/**
 * Code 128 barcode, horizontally centered (or left-aligned at MARGIN).
 * Module width is the largest of 3, 2, 1 dots that fits `maxWidth`, using
 * the subset-B worst case (11 modules a character + 35 for start, check,
 * stop); auto mode (A) can only make it shorter.
 */
function code128(y, value, height, opts = {}) {
  const data = barcodeData(value);
  if (!data) return { zpl: "", width: 0 };
  const maxWidth = opts.maxWidth ?? LABEL_WIDTH - 16;
  const modules = 11 * data.length + 35;
  let module = 3;
  while (module > 1 && modules * module > maxWidth) module -= 1;
  const width = modules * module;
  const x = opts.center ? Math.max(8, Math.floor((LABEL_WIDTH - width) / 2)) : MARGIN;
  return {
    zpl: `^BY${module},3,${height}^FO${x},${y}^BCN,${height},N,N,N,A^FD${data}^FS`,
    width,
  };
}

function box(x, y, w, h, thickness) {
  return `^FO${x},${y}^GB${w},${h},${thickness},B,0^FS`;
}

const KIND_LABEL = {
  auto: "",
  replacement: "Replacement card",
  warranty_remake: "Warranty remake",
  reprint: "Reprint",
};

const EYE_ORDER = { R: 0, L: 1 };
function byEye(a, b) {
  return (EYE_ORDER[a?.eye] ?? 2) - (EYE_ORDER[b?.eye] ?? 2);
}

function str(v, field) {
  if (v === null || v === undefined) return "";
  if (typeof v !== "string" && typeof v !== "number") {
    throw new CardError(`${field} is not text`);
  }
  return String(v);
}

function validate(card) {
  if (!card || typeof card !== "object") throw new CardError("card missing");
  if (typeof card.job_id !== "string" || !barcodeData(card.job_id)) {
    throw new CardError("job_id missing");
  }
  if (typeof card.job_ref_short !== "string") throw new CardError("job_ref_short missing");
  if (!Array.isArray(card.rows)) throw new CardError("rows missing");
  if (!Array.isArray(card.lenses)) throw new CardError("lenses missing");
  if (!card.frame || typeof card.frame !== "object") throw new CardError("frame missing");
  const slot = card.frame.trace_slot;
  if (slot !== null && slot !== undefined && !(Number.isInteger(slot) && slot >= 0)) {
    throw new CardError("trace_slot is not a whole number");
  }
  if (card.kind !== undefined && !(card.kind in KIND_LABEL)) {
    throw new CardError("unknown kind");
  }
}

export function traceSlotLabel(slot) {
  if (slot === null || slot === undefined) return "NO TRACE SLOT";
  return `Trace #${String(slot).padStart(3, "0")}`;
}

/** Render one card. Throws CardError if the card is malformed. */
export function renderCard(card) {
  validate(card);
  const out = [];
  out.push("^XA", "^CI28", `^PW${LABEL_WIDTH}`, `^LL${LABEL_LENGTH}`, "^LH0,0", "^PON");

  let y = 20;

  // --- Top: readable from about 1 m ---------------------------------------
  out.push(text(MARGIN, y, 96, card.job_ref_short, { width: CONTENT_WIDTH, center: true }));
  y += 104;
  out.push(code128(y, card.job_id, 110, { center: true }).zpl);
  y += 124;
  if (card.due_label !== null && card.due_label !== undefined && clean(card.due_label) !== "") {
    out.push(text(MARGIN, y, 64, str(card.due_label, "due_label"), { width: CONTENT_WIDTH, center: true }));
    y += 72;
  }
  if (card.replaces_earlier === true) {
    out.push(box(MARGIN, y, CONTENT_WIDTH, 60, 60));
    out.push(text(MARGIN, y + 10, 44, "REPLACES EARLIER CARD", { width: CONTENT_WIDTH, center: true, reverse: true }));
    y += 72;
  }
  y += 8;

  // --- Prescription table: R above L ---------------------------------------
  const cols = [
    { key: "eye", label: "", x: MARGIN, w: 70 },
    { key: "sph", label: "SPH", x: 90, w: 150 },
    { key: "cyl", label: "CYL", x: 240, w: 150 },
    { key: "axis", label: "AXIS", x: 390, w: 120 },
    { key: "add", label: "ADD", x: 510, w: 170 },
    { key: "pd", label: str(card.pd_label, "pd_label") || "PD", x: 680, w: LABEL_WIDTH - MARGIN - 680 },
  ];
  const headerH = 40;
  const rowH = 56;
  const rows = [...card.rows].sort(byEye);
  const tableTop = y;
  for (const c of cols) {
    if (c.label) out.push(text(c.x + 6, y + 6, fitHeight(c.label, c.w - 10, 30), c.label, { width: c.w - 8 }));
  }
  y += headerH;
  out.push(box(MARGIN, y, CONTENT_WIDTH, 2, 2));
  for (const row of rows) {
    for (const c of cols) {
      const v = str(row?.[c.key], `rows.${c.key}`);
      if (!v) continue;
      out.push(text(c.x + 6, y + 10, fitHeight(v, c.w - 10, 44), v, { width: c.w - 8 }));
    }
    y += rowH;
  }
  out.push(box(MARGIN, tableTop, CONTENT_WIDTH, y - tableTop + 4, 3));
  y += 10;
  if (card.table_note !== null && card.table_note !== undefined && clean(card.table_note) !== "") {
    out.push(text(MARGIN, y, 28, str(card.table_note, "table_note")));
    y += 36;
  }
  y += 10;

  // --- Lens per eye: SKU as text and barcode --------------------------------
  const lenses = [...card.lenses].sort(byEye);
  for (const lens of lenses) {
    const eye = clean(str(lens?.eye, "lenses.eye"));
    const sku = str(lens?.sku, "lenses.sku");
    if (sku && barcodeData(sku)) {
      out.push(text(MARGIN, y, 34, `${eye} lens  ${sku}`));
      y += 40;
      out.push(code128(y, sku, 64, { maxWidth: CONTENT_WIDTH }).zpl);
      y += 80;
    } else {
      const problem = str(lens?.problem, "lenses.problem") || "no lens SKU";
      out.push(text(MARGIN, y, 34, `${eye} lens  ${problem}`));
      y += 52;
    }
  }
  y += 6;

  // --- Frame: SKU, name, and the trace slot large ---------------------------
  const frame = card.frame;
  const frameText = [str(frame.sku, "frame.sku"), str(frame.name, "frame.name")]
    .map(clean)
    .filter(Boolean)
    .join("  ");
  out.push(text(MARGIN, y, 32, `Frame  ${frameText || "-"}`));
  y += 40;
  out.push(text(MARGIN, y, 100, traceSlotLabel(frame.trace_slot), { width: CONTENT_WIDTH, center: true }));
  y += 112;

  // --- Lens type, index, coatings -------------------------------------------
  out.push(text(MARGIN, y, 36, str(card.lens_line, "lens_line")));

  // --- Small print at the bottom ---------------------------------------------
  const small = [
    str(card.printed_at_label, "printed_at_label"),
    KIND_LABEL[card.kind] || "",
    card.replaces_earlier === true ? "REPLACES EARLIER CARD" : "",
  ]
    .map(clean)
    .filter(Boolean)
    .join("   ");
  out.push(text(MARGIN, LABEL_LENGTH - 44, 24, small));

  out.push("^PQ1", "^XZ");
  return out.filter(Boolean).join("\n") + "\n";
}
