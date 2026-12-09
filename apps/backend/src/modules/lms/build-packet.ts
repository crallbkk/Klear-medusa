import { MedusaError, Modules } from "@medusajs/framework/utils";
import type { MedusaContainer } from "@medusajs/framework/types";
import { PRESCRIPTION_MODULE } from "../prescription/service";
import type PrescriptionModuleService from "../prescription/service";
import {
  RX_METADATA_SECRET_ENV,
  verifyPrescriptionSignature,
} from "../prescription/rx-signature";
import {
  LENS_TYPES,
  lensRequiresPrescription,
  type BuildPacketResult,
  type LabJobPacket,
  type LabJobSnapshot,
  type LensType,
} from "./types";
import { captureException } from "../../lib/observability/sentry";
import { errorKind } from "../../lib/observability/error-kind";
import { thaiAddressLevels } from "../../lib/thai-address";

/**
 * Orchestrator: given a Medusa order id, compose a lab-job build result.
 *
 * ── The wire contract ─────────────────────────────────────────────────────
 * The storefront stamps everything the lab needs onto Medusa metadata at
 * checkout (Website repo `src/lib/cart/to-medusa.ts`). Metadata is the SINGLE
 * source of truth — this module never reconstructs the order from anything
 * else.
 *
 *   LINE-ITEM metadata (per Medusa line):
 *     klear_kind                 "frame" | "lens"  (frame line is authoritative)
 *     klear_line_id              correlates the frame + lens halves
 *     klear_sku                  frame SKU (frame line)
 *     klear_lens_config          { lens_type, index, coating_addons } | null
 *     klear_prescription_id      string | null   (Rx captured at checkout; on a
 *                                "pending" line it is the EMPTY send-later
 *                                placeholder, never a prescription to cut from)
 *     klear_prescription_status  "active" | "pending"
 *
 *   ORDER-LEVEL metadata (send-later flow, Website PR #126):
 *     klear_prescription_status  "active" | "pending"  (stamped at checkout)
 *     klear_prescription_id      written by POST /api/order/[id]/prescription
 *                                when the customer submits their Rx post-order
 *
 * Prescription resolution order:
 *   1. line-item klear_prescription_id, UNLESS the line is "pending" (its id
 *      is the placeholder: decrypting it failed the job for good, even after
 *      the customer sent the real prescription), else
 *   2. order-level klear_prescription_id (send-later Rx submitted post-order), else
 *   3. if any pending status → "pending_rx" (waiting, NOT broken), else
 *   4. Rx-requiring lens with no id → "failed".
 *
 * Never throws for a business condition — returns a discriminated
 * BuildPacketResult so the subscriber persists a durable row for ops.
 *
 * Encapsulates the only sanctioned cross-module decrypt call:
 *   prescription.decryptForLabHandoff(prescription_id)
 */

export interface BuildPacketOptions {
  container: MedusaContainer;
  orderId: string;
}

/** Klear metadata shape stamped onto each line item at checkout. */
interface KlearLineMetadata {
  klear_kind?: "frame" | "lens";
  klear_sku?: string;
  klear_lens_config?: {
    lens_type?: string;
    index?: number | null;
    coating_addons?: string[];
  } | null;
  klear_prescription_id?: string | null;
  /** HMAC-SHA256(base64url) of klear_prescription_id, stamped server-side by
   *  the storefront. MUST verify before any decrypt — see rx-signature.ts. */
  klear_prescription_sig?: string | null;
  klear_prescription_status?: "active" | "pending";
}

/** Klear metadata stamped onto the ORDER (cart → order + send-later write). */
interface KlearOrderMetadata {
  klear_prescription_id?: string | null;
  klear_prescription_sig?: string | null;
  klear_prescription_status?: "active" | "pending";
}

const ALLOWED_LENS_TYPES: ReadonlySet<string> = new Set<string>(LENS_TYPES);

function buildCustomer(
  shipping: Record<string, unknown> | null | undefined,
): { customer: LabJobPacket["customer"]; error: string | null } {
  if (!shipping) {
    return { customer: undefined as never, error: "order has no shipping address" };
  }
  const name = [shipping.first_name, shipping.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!name) {
    return { customer: undefined as never, error: "shipping address has no name" };
  }
  const phone = (shipping.phone as string | undefined) ?? "";
  if (!phone) {
    return { customer: undefined as never, error: "shipping address has no phone" };
  }
  // The lab is a Thai party: give it the Thai area the storefront recorded
  // (same guarded read as the Shippop mapping), not the display fields, which
  // are English on an English-locale order. `city` keeps the storefront's
  // "amphoe, tambon" shape. Only COMPLETE trusted metadata is used (never a
  // Thai level mixed with an English display fallback); otherwise — older
  // orders, Admin-edited postcodes, hand-edited metadata — the display fields
  // pass through as before. Known limit, shared with the Shippop mapping: an
  // Admin edit that changes the subdistrict but keeps the postcode leaves the
  // old metadata trusted (clear it when editing an address in Admin); packets
  // are built at order time, so only a later rebuild could pick that up.
  const { thai } = thaiAddressLevels(shipping);
  const city = thai
    ? `${thai.district}, ${thai.subdistrict}`
    : ((shipping.city as string | undefined) ?? "");
  const province = thai ? thai.province : ((shipping.province as string | undefined) ?? "");
  return {
    customer: {
      name,
      phone,
      delivery_address: {
        line1: (shipping.address_1 as string | undefined) ?? "",
        line2: (shipping.address_2 as string | undefined) ?? undefined,
        city,
        province,
        postal_code: (shipping.postal_code as string | undefined) ?? "",
        country_code: "TH",
      },
    },
    error: null,
  };
}

type FrameLineItem = {
  product_id?: string | null;
  quantity?: number | null;
  metadata?: KlearLineMetadata | null;
};

/**
 * The order's one frame line, or why there is none to work from: exactly
 * one line with `metadata.klear_kind = "frame"`, quantity 1. Shared with
 * `lab-readiness`, which fills `frame_product_id` on older jobs by the
 * same choice (spec 2.5.2).
 */
export function frameLineOf<T extends FrameLineItem>(
  items: T[],
): { ok: true; line: T } | { ok: false; reason: string } {
  const frameLines = items.filter((it) => (it.metadata ?? {}).klear_kind === "frame");
  if (frameLines.length === 0) {
    return {
      ok: false,
      reason:
        "no frame line found (no line has metadata.klear_kind === 'frame') — " +
        "order predates the checkout metadata contract or was placed by a non-Klear client",
    };
  }
  // Do NOT silently process only the first pair (the original bug).
  if (frameLines.length > 1) return { ok: false, reason: "multi-pair orders not supported at MVP" };
  const line = frameLines[0];
  // A quantity > 1 frame line is a multi-pair order in disguise: the customer
  // paid for N pairs but a single packet would produce ONE. Same MVP wall as
  // multiple frame lines — fail durably, never silently under-produce.
  const quantity = line.quantity ?? 1;
  if (quantity !== 1) {
    return { ok: false, reason: `multi-pair orders not supported at MVP — quantity ${quantity} on frame line` };
  }
  return { ok: true, line };
}

export async function buildLabJobPacket(
  opts: BuildPacketOptions,
): Promise<BuildPacketResult> {
  const seen: { frame_product_id?: string | null } = {};
  const result = await buildPacket_(opts, seen);
  if (result.outcome === "skip" || seen.frame_product_id === undefined) return result;
  return { ...result, frame_product_id: seen.frame_product_id };
}

async function buildPacket_(
  opts: BuildPacketOptions,
  seen: { frame_product_id?: string | null },
): Promise<BuildPacketResult> {
  const { container, orderId } = opts;
  const jobRef = `klear-${orderId}`;

  // Resolve Medusa's built-in order module from the container.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderModule: any = container.resolve(Modules.ORDER);
  // retrieveOrder THROWS MedusaError NOT_FOUND for a missing order (it never
  // returns null). Turn that into a durable `failed` result: otherwise a job
  // whose order was deleted makes every heal sweep throw, forever. Any other
  // error (DB down) still throws, so the caller retries.
  let order;
  try {
    order = await orderModule.retrieveOrder(orderId, {
      relations: ["items", "shipping_address"],
    });
  } catch (err) {
    if (err instanceof MedusaError && err.type === MedusaError.Types.NOT_FOUND) {
      order = null;
    } else {
      throw err;
    }
  }
  if (!order) {
    return {
      outcome: "failed",
      // No order id in the sentence: this reason is stored on the job, and
      // an order id is not for everyone who can see a job (`jobFor`).
      reason: "the order was not found",
      snapshot: { job_ref: jobRef, klear_order_id: orderId },
    };
  }
  if (!order.items || order.items.length === 0) {
    return {
      outcome: "failed",
      reason: "order has no line items",
      snapshot: { job_ref: jobRef, klear_order_id: orderId },
    };
  }

  // Select the FRAME lines. The frame line is authoritative — it carries
  // klear_lens_config + klear_prescription_id (the paired lens line exists
  // only so the lens upcharge reaches the order total).
  const found = frameLineOf(order.items as Array<FrameLineItem & { variant_sku?: string | null }>);
  if (!found.ok) {
    return {
      outcome: "failed",
      reason: found.reason,
      snapshot: { job_ref: jobRef, klear_order_id: orderId },
    };
  }
  const frameLine = found.line;
  seen.frame_product_id = typeof frameLine.product_id === "string" && frameLine.product_id ? frameLine.product_id : null;

  const lineMeta = (frameLine.metadata ?? {}) as KlearLineMetadata;
  const orderMeta = (order.metadata ?? {}) as KlearOrderMetadata;

  const frame_sku = lineMeta.klear_sku ?? frameLine.variant_sku ?? "";
  const lensConfig = lineMeta.klear_lens_config ?? null;
  const rawLensType = lensConfig?.lens_type;
  const lens_index = lensConfig?.index ?? null;
  const coating_addons = lensConfig?.coating_addons ?? [];

  // A line marked "pending" (send-later) carries the id of the EMPTY
  // placeholder prescription the storefront saves at checkout (status
  // `pending`, no values). It is never the prescription to cut: the real one
  // arrives later on the ORDER's metadata. Reading the placeholder made the
  // job `failed` ("refusing to decrypt"), a state the heal sweep does not
  // cover and a retry repeats, so a send-later order never reached the lab.
  const linePending = lineMeta.klear_prescription_status === "pending";
  // `|| null` (not `??`): normalise empty-string ids to null so a blank
  // line-level id falls through to the order-level id instead of masking it.
  const lineRxId = linePending ? null : lineMeta.klear_prescription_id || null;
  const orderRxId = orderMeta.klear_prescription_id || null;
  const prescriptionId = lineRxId ?? orderRxId;
  // The signature must come from the SAME source as the id it signs.
  const prescriptionSig = lineRxId
    ? (lineMeta.klear_prescription_sig ?? null)
    : orderRxId
      ? (orderMeta.klear_prescription_sig ?? null)
      : null;
  const isPending =
    lineMeta.klear_prescription_status === "pending" ||
    orderMeta.klear_prescription_status === "pending";

  // Frame-only order: no lens config anywhere AND no prescription signal.
  // Legitimately needs no lab job.
  if (!lensConfig && !prescriptionId && !isPending) {
    return {
      outcome: "skip",
      order_id: orderId,
      reason: "frame-only order — no lens configuration and no prescription",
    };
  }

  // A prescription/pending signal with no lens configuration is contradictory
  // (there is nothing for the lab to cut). Surface it rather than guess.
  if (!lensConfig) {
    return {
      outcome: "failed",
      reason:
        "line carries a prescription/pending status but no lens configuration",
      snapshot: { job_ref: jobRef, klear_order_id: orderId, frame_sku },
    };
  }

  // The lab cannot cut without knowing WHICH frame. Missing both klear_sku
  // and variant_sku means the packet would carry an empty SKU — fail loudly.
  if (!frame_sku) {
    return {
      outcome: "failed",
      reason: "frame line has no SKU (klear_sku and variant_sku both empty)",
      snapshot: { job_ref: jobRef, klear_order_id: orderId },
    };
  }

  // Validate the lens vocabulary — NO silent defaulting.
  if (typeof rawLensType !== "string" || !ALLOWED_LENS_TYPES.has(rawLensType)) {
    return {
      outcome: "failed",
      // The value comes from line metadata a client wrote; it is stored on
      // the job and shown on the queue, so only a short plain word is kept.
      reason: `unknown lens type: ${
        typeof rawLensType === "string" && /^[\w-]{1,40}$/.test(rawLensType)
          ? rawLensType
          : "(not a lens type)"
      }`,
      snapshot: {
        job_ref: jobRef,
        klear_order_id: orderId,
        frame_sku,
        lens_index,
        coating_addons,
      },
    };
  }
  const lens_type = rawLensType as LensType;

  // Validate shipping/customer — missing address/phone is a failure trigger.
  const { customer, error: customerError } = buildCustomer(
    order.shipping_address,
  );
  if (customerError) {
    return {
      outcome: "failed",
      reason: customerError,
      snapshot: {
        job_ref: jobRef,
        klear_order_id: orderId,
        frame_sku,
        lens_type,
        lens_index,
        coating_addons,
      },
    };
  }

  const baseSnapshot: LabJobSnapshot = {
    job_ref: jobRef,
    klear_order_id: orderId,
    frame_sku,
    lens_type,
    lens_index,
    coating_addons,
    customer,
  };

  // Resolve the prescription.
  if (lensRequiresPrescription(lens_type)) {
    if (!prescriptionId) {
      if (isPending) {
        // Customer legitimately paid first and will send their Rx within 7
        // days (send-later flow). Not broken — waiting.
        return {
          outcome: "pending_rx",
          reason:
            "awaiting customer prescription (send-later) — retry once the Rx is submitted",
          snapshot: baseSnapshot,
        };
      }
      return {
        outcome: "failed",
        reason: `lens type ${lens_type} requires a prescription but none is linked`,
        snapshot: baseSnapshot,
      };
    }

    // ── PDPA gate: verify the metadata signature BEFORE any decrypt ──────
    // klear_prescription_id is client-controllable (the Store API accepts
    // line metadata with just a publishable key). Only the storefront's
    // server-side stamping paths hold KLEAR_RX_METADATA_SECRET, and they
    // sign the id ONLY AFTER proving the caller owns it (the server-side
    // ownership gate in syncCheckoutCart / the send-later route). A valid
    // HMAC is therefore proof the id passed that gate — a client can't mint
    // one for an id it doesn't own.
    const secret = process.env[RX_METADATA_SECRET_ENV];
    if (!secret) {
      // Fail closed: without the secret we cannot distinguish a legitimate
      // id from a forged one, so we never decrypt. Config fix + retry heals.
      return {
        outcome: "failed",
        reason:
          `prescription signature could not be verified — ${RX_METADATA_SECRET_ENV} ` +
          "is not configured on the Medusa server",
        snapshot: baseSnapshot,
      };
    }

    // Missing vs mismatched are DIFFERENT failures: a missing signature is a
    // legacy order (pre-signing) or a storefront stamping bug — an ops
    // problem, not a security incident.
    if (!prescriptionSig) {
      return {
        outcome: "failed",
        reason:
          "prescription signature missing — order predates metadata signing " +
          "or storefront stamping failed; manual ops relink required",
        snapshot: baseSnapshot,
      };
    }
    if (!verifyPrescriptionSignature(prescriptionId, prescriptionSig, secret)) {
      // Deliberately NOT pending_rx: a present id with a mismatched sig is
      // tampering or a secret mismatch, not a customer we're waiting on.
      return {
        outcome: "failed",
        reason: "prescription signature invalid — possible tampering",
        snapshot: baseSnapshot,
      };
    }

    // Decrypt via the prescription module's one sanctioned path.
    const prescriptionService = container.resolve(
      PRESCRIPTION_MODULE,
    ) as PrescriptionModuleService;
    try {
      const prescription =
        await prescriptionService.decryptForLabHandoff(prescriptionId);
      return {
        outcome: "ok",
        packet: {
          job_ref: jobRef,
          klear_order_id: orderId,
          frame_sku,
          lens_type,
          lens_index,
          coating_addons,
          prescription,
          customer,
          submitted_at: new Date().toISOString(),
        },
      };
    } catch (err) {
      // NEVER put the packet/prescription/customer objects into `extra` here
      // — only opaque ids. The decrypted Rx, if any was partially read before
      // the throw, must not ride along on this event. Nor the error's own
      // text: a parse error on the vault's answer quotes the start of the
      // body, which for a decrypt is prescription data. Only its kind goes.
      captureException(new Error(`build-packet decrypt failed: ${errorKind(err)}`), {
        tags: { module: "lms", fn: "build-packet", reason: "decrypt_failed" },
        extra: { order_id: orderId, job_ref: jobRef },
      });
      return {
        outcome: "failed",
        // A fixed sentence: this reason is stored on the job and shown
        // on the queue, and the error's own text is not ours to vouch for.
        // The error itself went to Sentry above.
        reason: "prescription decrypt failed",
        snapshot: baseSnapshot,
      };
    }
  }

  // non_prescription (plano): a real lab job with no Rx to cut. Reached even
  // when a pending/prescription flag is present alongside — DELIBERATE: the
  // customer chose plano lenses, so any Rx signal on the line is vestigial
  // (e.g. a send-later flag left over from an earlier configurator pass) and
  // must not block the plano job.
  return {
    outcome: "ok",
    packet: {
      job_ref: jobRef,
      klear_order_id: orderId,
      frame_sku,
      lens_type,
      lens_index,
      coating_addons,
      prescription: null,
      customer,
      submitted_at: new Date().toISOString(),
    },
  };
}
