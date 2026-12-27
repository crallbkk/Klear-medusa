// GET /admin/lab-stations/[station]: which jobs a station is shown, and that
// nothing of the packet or the order is in the list (spec 6.2).

import { GET as station } from "../../lab-stations/[station]/route";
import { LMS_MODULE } from "../../../../modules/lms/service";

jest.mock("../../../../lib/observability/sentry", () => ({ captureException: jest.fn() }));

const row = (id: string, stage: string | null, created: string, over: object = {}) => ({
  id,
  order_id: "order_SECRET",
  status: "queued",
  stage,
  stage_since: new Date(),
  created_at: new Date(created),
  on_hold: false,
  hold_reason: null,
  cut_question_pending: false,
  remake_count: 0,
  last_error: "SECRET",
  frame_sku: "KLR-SECRET",
  ...over,
});

const ROWS = [
  row("late", "printed", "2026-12-03"),
  row("early", "printed", "2026-12-01"),
  row("card", "ready", "2026-12-02"),
  row("nocard", "ready", "2026-11-30"),
  row("held", "printed", "2026-11-01", { on_hold: true, hold_reason: "SECRET" }),
  row("question", "ready", "2026-11-01", { cut_question_pending: true }),
  row("failed", null, "2026-11-01", { status: "failed" }),
  row("edge", "lens_issued", "2026-12-01"),
  row("mount", "edged", "2026-12-01"),
  row("qc", "mounted", "2026-12-02"),
  row("qcfail", "qc_failed", "2026-12-01"),
  row("pack", "qc_passed", "2026-12-01"),
  row("out", "sent_to_lab", "2026-12-01"),
  row("back", "received_from_lab", "2026-12-01"),
];

async function get(name: string, over: object = {}) {
  const lms = {
    cancelledJobsWithCardToShred: jest.fn().mockResolvedValue([]),
    listQueue: jest.fn().mockResolvedValue(ROWS),
    lensStockOfReadyJobs: jest.fn().mockResolvedValue(new Map()),
    listLabJobs: jest.fn().mockResolvedValue([]),
    cardFlagsOf: jest.fn().mockResolvedValue(new Map()),
    printAgentLastPoll: jest.fn().mockResolvedValue(new Date()),
    jobsWithPrintedCard: jest.fn().mockResolvedValue(new Set(["card"])),
    ...over,
  };
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const req = {
    params: { station: name },
    scope: {
      resolve: (key: string) => {
        if (key === LMS_MODULE) return lms;
        if (key === "query") return { graph: async () => ({ data: [] }) };
        throw new Error(key);
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await station(req as any, res as any);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0][0], lms };
}
const ids = (body: { jobs: Array<{ id: string }> }) => body.jobs.map((j) => j.id);

describe("GET /admin/lab-stations/[station]", () => {
  it("shows each station its own jobs, the oldest order first, and none that ops must see to", async () => {
    const pick = await get("pick");
    expect(ids(pick.body)).toEqual(["early", "card", "late"]);
    expect(pick.body.waiting_for_card).toBe(1);
    expect(pick.lms.jobsWithPrintedCard).toHaveBeenCalledWith(expect.arrayContaining(["card", "nocard"]));
    expect(ids((await get("edge")).body)).toEqual(["edge"]);
    expect(ids((await get("mount")).body)).toEqual(["mount"]);
    expect(ids((await get("qc")).body)).toEqual(["qcfail", "qc"]);
    expect(ids((await get("pack")).body)).toEqual(["pack"]);
    for (const s of ["pick", "pack"]) expect([s, (await get(s)).body.needs_ops]).toEqual([s, 3]);
  });

  it("keeps every kind of job ops must see to out of the list, and counts it", async () => {
    // Each in place of the job at `ready` with a printed card.
    const kinds: Array<[string, object]> = [
      ["a lens not stocked", { hold_kind: "lens_not_stocked", on_hold: true }],
      ["a frame not traced", { hold_kind: "frame_not_traced", on_hold: true }],
      ["waiting for a prescription", { status: "pending_rx" }],
    ];
    for (const [kind, over] of kinds) {
      const { body } = await get("pick", { listQueue: jest.fn().mockResolvedValue([row("card", "ready", "2026-12-02", over)]) });
      expect([kind, ids(body), body.needs_ops]).toEqual([kind, [], 1]);
    }
    for (const flag of ["card_replace", "card_shred", "card_not_printed"]) {
      const { body } = await get("pick", {
        listQueue: jest.fn().mockResolvedValue([row("card", "ready", "2026-12-02")]),
        cardFlagsOf: jest.fn().mockResolvedValue(new Map([["card", { [flag]: true }]])),
      });
      expect([flag, ids(body), body.needs_ops]).toEqual([flag, [], 1]);
    }
  });

  it("sends named fields only: no order, no SKU, no typed text", async () => {
    for (const s of ["pick", "edge", "mount", "qc", "pack"]) {
      const { body } = await get(s);
      expect([s, JSON.stringify(body).includes("SECRET")]).toEqual([s, false]);
      expect(Object.keys(body.jobs[0])).not.toEqual(expect.arrayContaining(["order_id"]));
    }
  });

  it("answers 404 for a station there is not", async () => {
    for (const s of ["", "ship", "PICK", "constructor"]) expect([s, (await get(s)).status]).toEqual([s, 404]);
  });

  it("lists the jobs at ready when the printed cards cannot be read, and logs no detail", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const { body } = await get("pick", { jobsWithPrintedCard: jest.fn().mockRejectedValue(new Error("select sph_right")) });
    expect(ids(body)).toEqual(["nocard", "early", "card", "late"]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/sph_right/);
    log.mockRestore();
  });
});
