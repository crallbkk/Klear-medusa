import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { GET } from "../lab-alerts/route";
import { LMS_MODULE } from "../../../modules/lms/service";

jest.mock("../../../lib/observability/sentry", () => ({ captureException: jest.fn() }));

const SECRET = "s".repeat(48);

function makeRes() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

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

const row = (over: Record<string, unknown>) => ({
  id: "labjob_1",
  order_id: "order_1",
  status: "queued",
  last_error: null,
  stage: "ready",
  stage_since: new Date("2026-12-09T01:00:00Z"),
  stage_version: 1,
  remake_count: 0,
  on_hold: false,
  hold_reason: null,
  hold_kind: null,
  frame_product_id: "prod_traced",
  cut_question_pending: false,
  event_seq: 1,
  created_at: new Date("2026-12-09T00:00:00Z"),
  ...over,
});

function makeReq(opts: { query?: Record<string, unknown>; queue: unknown[]; packets: Record<string, unknown>; holds?: Map<string, Map<string, Date>> }) {
  const { lensNotStocked } = jest.requireActual("../../../modules/lms/readiness");
  const lms = {
    listQueue: jest.fn().mockResolvedValue(opts.queue),
    lensStockOfReadyJobs: jest.fn(async (ids: string[]) => new Map(ids.map((id) => [id, lensNotStocked(opts.packets[id])]))),
    latestSystemHolds: jest.fn().mockResolvedValue(opts.holds ?? new Map()),
  };
  const query = {
    graph: jest.fn(async ({ filters }: { filters: { id: string[] } }) => ({
      data: filters.id.map((id) => ({ id, metadata: id === "prod_traced" ? { edger_trace_slot: 3 } : {} })),
    })),
  };
  return {
    lms,
    req: {
      headers: { authorization: `Bearer ${SECRET}` },
      query: opts.query ?? {},
      scope: {
        resolve: jest.fn((key: string) => {
          if (key === LMS_MODULE) return lms;
          if (key === ContainerRegistrationKeys.QUERY) return query;
          throw new Error(`unexpected resolve(${key})`);
        }),
      },
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (req: unknown, res: unknown) => GET(req as any, res as any);

describe("GET /ops-feed/lab-alerts (spec 2.3.5.5)", () => {
  const saved = process.env.KLEAR_OPS_FEED_SECRET;
  beforeEach(() => {
    process.env.KLEAR_OPS_FEED_SECRET = SECRET;
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    if (saved === undefined) delete process.env.KLEAR_OPS_FEED_SECRET;
    else process.env.KLEAR_OPS_FEED_SECRET = saved;
  });

  it("is closed without the feed secret", async () => {
    delete process.env.KLEAR_OPS_FEED_SECRET;
    const { req, lms } = makeReq({ queue: [], packets: {} });
    const res = makeRes();
    await call(req, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(lms.listQueue).not.toHaveBeenCalled();
  });

  it("refuses any parameter", async () => {
    const { req } = makeReq({ query: { after: "x" }, queue: [], packets: {} });
    const res = makeRes();
    await call(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("lists the jobs in the two readiness columns with kind and since, and nothing else", async () => {
    const heldAt = new Date("2026-12-09T02:00:00Z");
    const { req } = makeReq({
      queue: [
        row({ id: "labjob_lens", order_id: "order_lens", on_hold: true, hold_kind: "lens_not_stocked" }),
        row({ id: "labjob_frame", order_id: "order_frame", frame_product_id: "prod_plain" }),
        row({ id: "labjob_fit", order_id: "order_fit" }),
        row({ id: "labjob_printed", order_id: "order_printed", stage: "printed", frame_product_id: "prod_plain" }),
      ],
      packets: {
        labjob_lens: { lens_type: "single_vision", lens_index: 1.56, prescription: { ...RX, sph_left: -12 } },
        labjob_frame: { lens_type: "single_vision", lens_index: 1.56, prescription: RX },
        labjob_fit: { lens_type: "single_vision", lens_index: 1.56, prescription: RX },
      },
      holds: new Map([["labjob_lens", new Map([["lens_not_stocked", heldAt]])]]),
    });
    const res = makeRes();
    await call(req, res);
    const body = res.json.mock.calls[0][0];
    expect(body).toEqual({
      alerts: [
        { order_id: "order_lens", lab_job_id: "labjob_lens", kind: "lens_not_stocked", since: heldAt.toISOString() },
        { order_id: "order_frame", lab_job_id: "labjob_frame", kind: "frame_not_traced", since: "2026-12-09T01:00:00.000Z" },
      ],
    });
    expect(JSON.stringify(body)).not.toMatch(/LENS-SV|prod_|sph|"-12"|M1200/);
  });

  it("answers a fixed sentence on a failure", async () => {
    const { req, lms } = makeReq({ queue: [], packets: {} });
    lms.listQueue.mockRejectedValueOnce(new Error("select secret from x"));
    const res = makeRes();
    await call(req, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toMatch(/secret/);
  });
});
