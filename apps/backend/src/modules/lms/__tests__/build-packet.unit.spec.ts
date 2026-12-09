import { buildLabJobPacket } from "../build-packet";
import { captureException } from "../../../lib/observability/sentry";

jest.mock("../../../lib/observability/sentry", () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
import { PRESCRIPTION_MODULE } from "../../prescription/service";
import {
  RX_METADATA_SECRET_ENV,
  signPrescriptionId,
} from "../../prescription/rx-signature";
import { MedusaError, Modules } from "@medusajs/framework/utils";
import type { PrescriptionData } from "../types";

const TEST_SECRET = "unit-test-rx-secret";
/** Genuine signature for an Rx id, as the storefront server would stamp it
 *  after its ownership gate. */
const sig = (id: string) => signPrescriptionId(id, TEST_SECRET);

beforeEach(() => {
  process.env[RX_METADATA_SECRET_ENV] = TEST_SECRET;
});

afterEach(() => {
  delete process.env[RX_METADATA_SECRET_ENV];
});

/**
 * Unit tests for buildLabJobPacket. Mocks the container so we exercise the
 * orchestrator's metadata-driven composition + failure matrix without
 * spinning up Medusa.
 */

function makeContainer(opts: {
  order: unknown;
  decryptedRx?: unknown;
  decryptImpl?: (prescriptionId: string) => Promise<unknown>;
}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderModule: any = {
    retrieveOrder: jest.fn().mockResolvedValue(opts.order),
  };
  const decryptForLabHandoff = jest.fn(
    opts.decryptImpl ??
      (async (_id: string) => opts.decryptedRx),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prescriptionService: any = { decryptForLabHandoff };
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === Modules.ORDER) return orderModule;
      if (key === PRESCRIPTION_MODULE) return prescriptionService;
      throw new Error(`unexpected resolve(${key})`);
    }),
  };
  return { container, decryptForLabHandoff };
}

const SHIPPING = {
  first_name: "สมชาย",
  last_name: "ใจดี",
  address_1: "123/45 ซอยสุขุมวิท 21",
  city: "วัฒนา",
  province: "กรุงเทพมหานคร",
  postal_code: "10110",
  phone: "+66812345678",
};

function frameLine(overrides: Record<string, unknown> = {}) {
  return {
    id: "item_1",
    variant_sku: "F-RD-001",
    quantity: 1,
    metadata: {
      klear_kind: "frame",
      klear_sku: "KLR-RD-001-BLACK-M",
      klear_prescription_id: "rx_1",
      klear_prescription_sig: sig("rx_1"),
      klear_prescription_status: "active",
      klear_lens_config: {
        lens_type: "single_vision",
        index: 1.67,
        coating_addons: ["anti_reflective"],
      },
      ...overrides,
    },
  };
}

function order(opts: {
  items?: unknown[];
  shipping?: unknown;
  metadata?: Record<string, unknown>;
  customer_id?: string | null;
} = {}) {
  return {
    id: "order_abc",
    customer_id: opts.customer_id === undefined ? "cus_1" : opts.customer_id,
    items: opts.items ?? [frameLine()],
    shipping_address: opts.shipping === undefined ? SHIPPING : opts.shipping,
    metadata: opts.metadata ?? {},
  };
}

const RX: PrescriptionData = {
  sph_right: -2.5,
  sph_left: -2.25,
  cyl_right: -1.0,
  cyl_left: -0.75,
  axis_right: 90,
  axis_left: 85,
  add_right: null,
  add_left: null,
  pd_right: 31,
  pd_left: 31,
};

describe("buildLabJobPacket — happy path", () => {
  it("composes a packet from frame-line metadata + decrypted Rx", async () => {
    const { container, decryptForLabHandoff } = makeContainer({
      order: order(),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    const p = result.packet;
    expect(p.klear_order_id).toBe("order_abc");
    expect(p.frame_sku).toBe("KLR-RD-001-BLACK-M");
    expect(p.lens_type).toBe("single_vision");
    expect(p.lens_index).toBe(1.67);
    expect(p.coating_addons).toEqual(["anti_reflective"]);
    expect(p.prescription).toEqual(RX);
    expect(p.customer.name).toBe("สมชาย ใจดี");
    expect(p.customer.phone).toBe("+66812345678");
    expect(p.customer.delivery_address.country_code).toBe("TH");
    expect(p.job_ref).toBe("klear-order_abc");
    // Decrypt is called with the prescription id from metadata, not order id.
    expect(decryptForLabHandoff).toHaveBeenCalledWith("rx_1");
  });

  it("reports the frame line's product for the trace slot (spec 2.5.2)", async () => {
    const withProduct = { ...frameLine(), product_id: "prod_rd_001" };
    const { container } = makeContainer({ order: order({ items: [withProduct] }), decryptedRx: RX });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await buildLabJobPacket({ container: container as any, orderId: "order_abc" });
    expect(result).toMatchObject({ outcome: "ok", frame_product_id: "prod_rd_001" });

    // A line with no product (a deleted product) reports null, not absent.
    const { container: c2 } = makeContainer({ order: order(), decryptedRx: RX });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r2 = await buildLabJobPacket({ container: c2 as any, orderId: "order_abc" });
    expect(r2).toMatchObject({ outcome: "ok", frame_product_id: null });
  });

  it("prefers the line-item prescription id, ignoring order-level", async () => {
    const { decryptForLabHandoff, container } = makeContainer({
      order: order({ metadata: { klear_prescription_id: "rx_ORDER" } }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    expect(decryptForLabHandoff).toHaveBeenCalledWith("rx_1");
  });

  it("falls back to the ORDER-level prescription id (send-later, submitted post-order)", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_sig: null,
      klear_prescription_status: "pending",
    });
    const { decryptForLabHandoff, container } = makeContainer({
      order: order({
        items: [line],
        metadata: {
          klear_prescription_id: "rx_ORDER",
          klear_prescription_sig: sig("rx_ORDER"),
          klear_prescription_status: "active",
        },
      }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    expect(decryptForLabHandoff).toHaveBeenCalledWith("rx_ORDER");
  });

  // The storefront stamps the id (and signature) of the empty "pending"
  // placeholder prescription on a send-later line: Website
  // `prescription-view.tsx` → `to-medusa.ts`. The two tests above model that
  // line with a null id, which is not what a real order carries.
  it("send-later line carrying its placeholder id: uses the ORDER-level prescription once it lands", async () => {
    const line = frameLine({
      klear_prescription_id: "rx_STUB",
      klear_prescription_sig: sig("rx_STUB"),
      klear_prescription_status: "pending",
    });
    const { decryptForLabHandoff, container } = makeContainer({
      order: order({
        items: [line],
        metadata: {
          klear_prescription_id: "rx_ORDER",
          klear_prescription_sig: sig("rx_ORDER"),
          klear_prescription_status: "active",
        },
      }),
      // The placeholder is `pending` in Supabase: the vault refuses it.
      decryptImpl: async (id: string) => {
        if (id === "rx_STUB") throw new Error("Prescription rx_STUB is pending — refusing to decrypt");
        return RX;
      },
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    expect(decryptForLabHandoff).toHaveBeenCalledTimes(1);
    expect(decryptForLabHandoff).toHaveBeenCalledWith("rx_ORDER");
  });

  it("send-later line carrying its placeholder id, nothing submitted yet: pending_rx, never a decrypt", async () => {
    const line = frameLine({
      klear_prescription_id: "rx_STUB",
      klear_prescription_sig: sig("rx_STUB"),
      klear_prescription_status: "pending",
    });
    const { decryptForLabHandoff, container } = makeContainer({
      order: order({ items: [line], metadata: { klear_prescription_status: "pending" } }),
      decryptImpl: async () => {
        throw new Error("Prescription rx_STUB is pending — refusing to decrypt");
      },
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    // `failed` here is the bug: the heal job sweeps `pending_rx` only.
    expect(result.outcome).toBe("pending_rx");
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("falls back to variant_sku when klear_sku is absent", async () => {
    const line = frameLine({ klear_sku: undefined });
    const { container } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    expect(result.packet.frame_sku).toBe("F-RD-001");
  });

  it("builds a plano job with null prescription for non_prescription lenses", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_status: "active",
      klear_lens_config: {
        lens_type: "non_prescription",
        index: null,
        coating_addons: [],
      },
    });
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({ items: [line] }),
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    expect(result.packet.lens_type).toBe("non_prescription");
    expect(result.packet.prescription).toBeNull();
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });
});

describe("buildLabJobPacket — delivery address is Thai for the lab", () => {
  const THAI_META = {
    subdistrict: "คลองเตยเหนือ",
    district: "วัฒนา",
    province_th: "กรุงเทพมหานคร",
    postal_code: "10110",
  };
  async function addressFor(shipping: unknown) {
    const { container } = makeContainer({ order: order({ shipping }), decryptedRx: RX });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await buildLabJobPacket({ container: container as any, orderId: "order_abc" });
    if (result.outcome !== "ok") throw new Error(`expected ok, got ${result.outcome}`);
    return result.packet.customer.delivery_address;
  }

  it("English-locale order: city/province from the Thai metadata, not the English display fields", async () => {
    const addr = await addressFor({
      ...SHIPPING,
      city: "Watthana, Khlong Toei Nuea",
      province: "Bangkok",
      metadata: THAI_META,
    });
    expect(addr.city).toBe("วัฒนา, คลองเตยเหนือ");
    expect(addr.province).toBe("กรุงเทพมหานคร");
    expect(addr.postal_code).toBe("10110");
  });

  it("metadata for another postcode (Admin-corrected address) is ignored: display fields pass through", async () => {
    const addr = await addressFor({
      ...SHIPPING,
      city: "บางรัก, สีลม",
      postal_code: "10500",
      metadata: THAI_META,
    });
    expect(addr.city).toBe("บางรัก, สีลม");
    expect(addr.province).toBe("กรุงเทพมหานคร");
  });

  it("incomplete metadata never mixes Thai with the English display fields", async () => {
    const addr = await addressFor({
      ...SHIPPING,
      city: "Watthana, Khlong Toei Nuea",
      province: "Bangkok",
      metadata: { district: "วัฒนา", province_th: "กรุงเทพมหานคร", postal_code: "10110" },
    });
    expect(addr.city).toBe("Watthana, Khlong Toei Nuea");
    expect(addr.province).toBe("Bangkok");
  });

  it("older order without metadata: unchanged", async () => {
    const addr = await addressFor(SHIPPING);
    expect(addr.city).toBe("วัฒนา");
    expect(addr.province).toBe("กรุงเทพมหานคร");
  });
});

describe("buildLabJobPacket — skip", () => {
  it("skips a frame-only order (no lens config, no prescription)", async () => {
    const line = frameLine({
      klear_lens_config: null,
      klear_prescription_id: null,
      klear_prescription_status: "active",
    });
    const { container } = makeContainer({ order: order({ items: [line] }) });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("skip");
  });
});

describe("buildLabJobPacket — pending_rx", () => {
  it("returns pending_rx when an Rx lens has no id but line status is pending", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_status: "pending",
    });
    const { container } = makeContainer({ order: order({ items: [line] }) });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("pending_rx");
    if (result.outcome !== "pending_rx") return;
    expect(result.snapshot.klear_order_id).toBe("order_abc");
    expect(result.snapshot.lens_type).toBe("single_vision");
  });

  it("returns pending_rx when the ORDER-level status is pending", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_status: undefined,
    });
    const { container } = makeContainer({
      order: order({
        items: [line],
        metadata: { klear_prescription_status: "pending" },
      }),
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("pending_rx");
  });
});

describe("buildLabJobPacket — failed", () => {
  it("fails on an unknown lens type (no silent default)", async () => {
    const line = frameLine({
      klear_lens_config: {
        lens_type: "magic_lens",
        index: 1.6,
        coating_addons: [],
      },
    });
    const { container } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/unknown lens type/i);
    expect(result.reason).toMatch(/magic_lens/);
  });

  it("fails when an Rx-requiring lens has no prescription and is not pending", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_status: "active",
    });
    const { container } = makeContainer({ order: order({ items: [line] }) });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/requires a prescription/i);
  });

  it("fails (not silently drops) a multi-frame order", async () => {
    const { container } = makeContainer({
      order: order({ items: [frameLine(), frameLine({ klear_sku: "KLR-2" })] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/multi-pair/i);
    // It stopped before choosing a frame line, so it says nothing about one.
    expect(result).not.toHaveProperty("frame_product_id");
  });

  it("fails (not silently under-produces) a quantity-2 frame line", async () => {
    const line = { ...frameLine(), quantity: 2 };
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/multi-pair/i);
    expect(result.reason).toMatch(/quantity 2/);
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("fails when the frame line has no SKU at all", async () => {
    const line = {
      ...frameLine({ klear_sku: undefined }),
      variant_sku: undefined,
    };
    const { container } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/no SKU/i);
  });

  it("fails when a decrypt error is thrown", async () => {
    const { container } = makeContainer({
      order: order(),
      decryptImpl: async () => {
        throw new Error("Prescription rx_1 is deleted — refusing to decrypt");
      },
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/decrypt failed/i);
    // The reason is stored on the job: a fixed sentence, not the error's text.
    expect(result.reason).toBe("prescription decrypt failed");
  });

  it("reports a decrypt failure to Sentry by its kind, never the error's own text", async () => {
    // A parse error on the vault's answer quotes the start of the body, which
    // for a decrypt is prescription data.
    const reported = captureException as jest.Mock;
    reported.mockClear();
    const { container } = makeContainer({
      order: order(),
      decryptImpl: async () => {
        throw new SyntaxError('Unexpected token in JSON at position 9: {"sphere_od":-2.25');
      },
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    expect(reported).toHaveBeenCalledTimes(1);
    const sent = reported.mock.calls[0][0] as Error;
    expect(sent.message).toBe("build-packet decrypt failed: SyntaxError");
    expect(`${sent.message}\n${sent.stack}`).not.toMatch(/sphere|-2\.25/);
  });

  it("fails when the shipping address has no phone", async () => {
    const { container } = makeContainer({
      order: order({ shipping: { ...SHIPPING, phone: "" } }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/no phone/i);
  });

  it("fails when the order has no shipping address", async () => {
    const { container } = makeContainer({
      order: order({ shipping: null }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/no shipping address/i);
  });

  it("fails when no line carries klear_kind:frame", async () => {
    const { container } = makeContainer({
      order: order({ items: [{ id: "x", metadata: { klear_kind: "lens" } }] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/no frame line/i);
  });

  it("fails when the order has no line items", async () => {
    const { container } = makeContainer({
      order: order({ items: [] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/no line items/i);
  });
});

describe("buildLabJobPacket — prescription signature (PDPA gate)", () => {
  it("fails on a TAMPERED signature and never decrypts", async () => {
    const line = frameLine({
      klear_prescription_sig: sig("rx_someone_else"), // sig of a different id
    });
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/signature invalid/i);
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("fails on a MISSING signature with the ops-relink reason (S1 — not the tampering wording) and never decrypts", async () => {
    const line = frameLine({ klear_prescription_sig: null });
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({ items: [line] }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/signature missing/i);
    expect(result.reason).toMatch(/manual ops relink required/i);
    expect(result.reason).not.toMatch(/tampering/i);
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("fails closed (no decrypt) when the server has no signing secret", async () => {
    delete process.env[RX_METADATA_SECRET_ENV];
    const { container, decryptForLabHandoff } = makeContainer({
      order: order(),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/KLEAR_RX_METADATA_SECRET/);
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("verifies the ORDER-level signature for an order-level id", async () => {
    const line = frameLine({
      klear_prescription_id: null,
      klear_prescription_sig: null,
    });
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({
        items: [line],
        metadata: {
          klear_prescription_id: "rx_ORDER",
          klear_prescription_sig: sig("rx_TAMPERED"),
          klear_prescription_status: "active",
        },
      }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.reason).toMatch(/signature invalid/i);
    expect(decryptForLabHandoff).not.toHaveBeenCalled();
  });

  it("normalises an empty-string line id to the order-level id (sig checked against order source)", async () => {
    const line = frameLine({
      klear_prescription_id: "", // N1: "" must not mask the order-level id
      klear_prescription_sig: null,
    });
    const { container, decryptForLabHandoff } = makeContainer({
      order: order({
        items: [line],
        metadata: {
          klear_prescription_id: "rx_ORDER",
          klear_prescription_sig: sig("rx_ORDER"),
          klear_prescription_status: "active",
        },
      }),
      decryptedRx: RX,
    });
    const result = await buildLabJobPacket({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      container: container as any,
      orderId: "order_abc",
    });
    expect(result.outcome).toBe("ok");
    expect(decryptForLabHandoff).toHaveBeenCalledWith("rx_ORDER");
  });
});

describe("buildLabJobPacket — the order is gone", () => {
  function containerThrowing(err: unknown) {
    return {
      resolve: jest.fn((key: string) => {
        if (key === Modules.ORDER) return { retrieveOrder: jest.fn().mockRejectedValue(err) };
        throw new Error(`unexpected resolve(${key})`);
      }),
    };
  }

  it("a NOT_FOUND order is a durable failure, not a throw", async () => {
    const container = containerThrowing(
      new MedusaError(MedusaError.Types.NOT_FOUND, "Order with id: order_x was not found"),
    );
    const r = await buildLabJobPacket({ container: container as never, orderId: "order_x" });
    expect(r).toMatchObject({ outcome: "failed", reason: "the order was not found" });
  });

  it("any other order-module error still throws (infra, retried)", async () => {
    const container = containerThrowing(new Error("connection refused"));
    await expect(
      buildLabJobPacket({ container: container as never, orderId: "order_x" }),
    ).rejects.toThrow("connection refused");
  });
});
