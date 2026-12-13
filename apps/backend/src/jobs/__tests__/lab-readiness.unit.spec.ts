import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import labReadinessJob, { nextStep } from "../lab-readiness";
import { LMS_MODULE } from "../../modules/lms/service";
import { ProductionError } from "../../modules/lms/production";

jest.mock("../../lib/observability/sentry", () => ({ captureException: jest.fn() }));

const RX = {
  sph_right: -2,
  sph_left: -2,
  cyl_right: 0,
  cyl_left: 0,
  axis_right: null,
  axis_left: null,
  add_right: null,
  add_left: null,
  pd_right: 31,
  pd_left: 31,
};
const STOCKED = { lens_type: "single_vision", lens_index: 1.56, prescription: RX };
const UNSTOCKED = { ...STOCKED, prescription: { ...RX, sph_left: -12 } };

type Job = {
  id: string;
  order_id: string;
  stage: string;
  status: string;
  on_hold: boolean;
  hold_kind: "lens_not_stocked" | "frame_not_traced" | null;
  frame_product_id: string | null;
  event_seq: number;
  packet: Record<string, unknown>;
};

function job(over: Partial<Job>): Job {
  return {
    id: "labjob_1",
    order_id: "order_1",
    stage: "ready",
    status: "queued",
    on_hold: false,
    hold_kind: null,
    frame_product_id: "prod_traced",
    event_seq: 3,
    packet: STOCKED,
    ...over,
  };
}

function run(
  jobs: Job[],
  opts: { releasedByPerson?: string[]; apply?: jest.Mock; orderItems?: unknown[]; openCards?: jest.Mock } = {},
) {
  const apply = opts.apply ?? jest.fn().mockResolvedValue({});
  const lms = {
    openCards: opts.openCards ?? jest.fn().mockResolvedValue([]),
    settleCards: jest.fn().mockResolvedValue(undefined),
    voidCards: jest.fn().mockResolvedValue(undefined),
    expireCards: jest.fn().mockResolvedValue(undefined),
    listReadinessCandidates: jest.fn().mockResolvedValue(jobs.map(({ packet: _p, ...j }) => j)),
    lensStockOfReadyJobs: jest.fn(async (ids: string[]) => {
      const { lensNotStocked } = jest.requireActual("../../modules/lms/readiness");
      return new Map(jobs.filter((j) => ids.includes(j.id)).map((j) => [j.id, lensNotStocked(j.packet)]));
    }),
    jobsReleasedByAPerson: jest.fn().mockResolvedValue(new Set(opts.releasedByPerson ?? [])),
    fillFrameProductId: jest.fn().mockResolvedValue(true),
    applyProductionAction: apply,
  };
  const query = {
    graph: jest.fn(async ({ filters }: { filters: { id: string[] } }) => ({
      data: filters.id.map((id) => ({ id, metadata: id === "prod_traced" ? { edger_trace_slot: 7 } : {} })),
    })),
  };
  const orderModule = {
    retrieveOrder: jest.fn().mockResolvedValue({ items: opts.orderItems ?? [] }),
  };
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === LMS_MODULE) return lms;
      if (key === ContainerRegistrationKeys.QUERY) return query;
      if (key === Modules.ORDER) return orderModule;
      throw new Error(`unexpected resolve(${key})`);
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { done: labReadinessJob(container as any), lms, apply, orderModule };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("lab-readiness (spec 2.3.5, 2.5)", () => {
  it("holds an unstocked job with the fixed reason, its kind and the read event_seq", async () => {
    const { done, apply } = run([job({ packet: UNSTOCKED })]);
    await done;
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({
      job_id: "labjob_1",
      action: "HOLD",
      idempotency_key: "hold-unstocked:labjob_1:3",
      actor: { type: "system", id: "lab-readiness" },
      detail: { reason: "lens not stocked", kind: "lens_not_stocked", read_seq: 3 },
    });
  });

  it("holds an untraced frame, after the lens", async () => {
    const { done, apply } = run([job({ frame_product_id: "prod_plain" })]);
    await done;
    expect(apply.mock.calls[0][0]).toMatchObject({
      action: "HOLD",
      idempotency_key: "hold-untraced:labjob_1:3",
      detail: { kind: "frame_not_traced" },
    });
    const both = run([job({ frame_product_id: "prod_plain", packet: UNSTOCKED })]);
    await both.done;
    expect(both.apply.mock.calls[0][0].detail.kind).toBe("lens_not_stocked");
  });

  it("does nothing for a fit job", async () => {
    const { done, apply } = run([job({})]);
    await done;
    expect(apply).not.toHaveBeenCalled();
  });

  it("releases its own hold once the cause is gone, naming the kind", async () => {
    const { done, apply } = run([job({ on_hold: true, hold_kind: "lens_not_stocked", event_seq: 5 })]);
    await done;
    expect(apply.mock.calls[0][0]).toMatchObject({
      action: "RELEASE",
      idempotency_key: "release-unstocked:labjob_1:5",
      detail: { kind: "lens_not_stocked", read_seq: 5 },
    });
  });

  it("swaps the kind in one HOLD when another cause applies", async () => {
    const { done, apply } = run([
      job({ on_hold: true, hold_kind: "lens_not_stocked", frame_product_id: "prod_plain", event_seq: 6 }),
    ]);
    await done;
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toMatchObject({
      action: "HOLD",
      idempotency_key: "swap-hold:frame_not_traced:labjob_1:6",
      detail: { kind: "frame_not_traced", read_seq: 6 },
    });
  });

  it("does not hold again a job a person released", async () => {
    const { done, apply } = run([job({ packet: UNSTOCKED })], { releasedByPerson: ["labjob_1"] });
    await done;
    expect(apply).not.toHaveBeenCalled();
  });

  it("fills a missing frame product from the order's frame line before checking", async () => {
    const items = [{ product_id: "prod_traced", quantity: 1, metadata: { klear_kind: "frame" } }];
    const { done, apply, lms } = run([job({ frame_product_id: null })], { orderItems: items });
    await done;
    expect(lms.fillFrameProductId).toHaveBeenCalledWith("labjob_1", "prod_traced");
    expect(apply).not.toHaveBeenCalled();
  });

  it("holds as untraced a job whose frame line cannot be found", async () => {
    const { done, apply, lms } = run([job({ frame_product_id: null })], { orderItems: [] });
    await done;
    expect(lms.fillFrameProductId).not.toHaveBeenCalled();
    expect(apply.mock.calls[0][0].detail.kind).toBe("frame_not_traced");
  });

  it("skips a job a person acted on meanwhile and carries on with the rest", async () => {
    const apply = jest
      .fn()
      .mockRejectedValueOnce(new ProductionError("conflict", "the job changed"))
      .mockResolvedValueOnce({});
    const { done } = run(
      [job({ id: "labjob_1", packet: UNSTOCKED }), job({ id: "labjob_2", packet: UNSTOCKED })],
      { apply },
    );
    await done;
    expect(apply).toHaveBeenCalledTimes(2);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("sweeps stale job cards first, even with no job to check, and a failed sweep never stops the pass", async () => {
    const { done, lms } = run([]);
    await done;
    expect(lms.openCards).toHaveBeenCalled();

    const broken = run([job({ packet: UNSTOCKED })], { openCards: jest.fn().mockRejectedValue(new Error("select sph_right")) });
    await broken.done;
    expect(broken.apply).toHaveBeenCalledTimes(1);
    const line = (console.error as jest.Mock).mock.calls.map((c) => c.join(" ")).join("\n");
    expect(line).toMatch(/card sweep failed/);
    expect(line).not.toMatch(/sph_right/);
  });

  it("logs a reused key as an error, with no prescription or SKU in the line", async () => {
    const apply = jest.fn().mockRejectedValue(new ProductionError("key_reused", "x"));
    const { done } = run([job({ packet: UNSTOCKED })], { apply });
    await done;
    const line = (console.error as jest.Mock).mock.calls.map((c) => c.join(" ")).join("\n");
    expect(line).toMatch(/key reused for job labjob_1/);
    expect(line).not.toMatch(/LENS-SV|-12/);
  });
});

describe("nextStep", () => {
  const j = (over: Record<string, unknown>) => ({ id: "j", on_hold: false, hold_kind: null, event_seq: 1, ...over }) as never;
  it("never touches a person's hold", () => {
    expect(nextStep(j({ on_hold: true, hold_kind: null }), "lens_not_stocked", false)).toBeNull();
    expect(nextStep(j({ on_hold: true, hold_kind: null }), null, false)).toBeNull();
  });
  it("leaves a system hold that still applies", () => {
    expect(nextStep(j({ on_hold: true, hold_kind: "frame_not_traced" }), "frame_not_traced", false)).toBeNull();
  });
  it("still releases or swaps its own hold whatever a person did earlier", () => {
    const held = j({ on_hold: true, hold_kind: "lens_not_stocked", event_seq: 7 });
    expect(nextStep(held, null, true)).toMatchObject({ action: "RELEASE", detail: { kind: "lens_not_stocked", read_seq: 7 } });
    expect(nextStep(held, "frame_not_traced", true)).toMatchObject({ action: "HOLD", detail: { kind: "frame_not_traced", read_seq: 7 } });
  });
});
