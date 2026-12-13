import { GET as pending } from "../pending/route";
import { POST as done } from "../[id]/done/route";
import { POST as failed } from "../[id]/failed/route";
import { LMS_MODULE } from "../../../modules/lms/service";
import { pendingCards } from "../../../modules/lms/print-queue";

jest.mock("../../../lib/observability/sentry", () => ({ captureException: jest.fn() }));
jest.mock("../../../modules/lms/print-queue", () => ({ pendingCards: jest.fn() }));
const mockPending = pendingCards as jest.MockedFunction<typeof pendingCards>;

const SECRET = "p".repeat(48);

function makeRes() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}
function makeReq(opts: { auth?: string; body?: unknown; query?: Record<string, unknown>; lms?: unknown; session?: boolean }) {
  return {
    headers: opts.auth === undefined ? {} : { authorization: opts.auth },
    params: { id: "labprint_1" },
    query: opts.query ?? {},
    body: opts.body ?? {},
    // An admin session must open nothing here.
    ...(opts.session ? { auth_context: { actor_id: "user_admin", actor_type: "user" } } : {}),
    scope: {
      resolve: jest.fn((key: string) => {
        if (key === LMS_MODULE) return opts.lms;
        throw new Error(`unexpected resolve(${key})`);
      }),
    },
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (h: any, req: unknown, res: unknown) => h(req as any, res as any);

describe("the print agent's routes (spec 4.3)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LMS_PRINT_AGENT_SECRET = SECRET;
    delete process.env.KLEAR_OPS_FEED_SECRET;
    mockPending.mockReset();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    process.env = saved;
  });

  const lms = () => ({ markCardDone: jest.fn().mockResolvedValue(true), markCardFailed: jest.fn().mockResolvedValue(true) });

  it("are closed while the secret is unset or short", async () => {
    for (const value of [undefined, "short"]) {
      if (value === undefined) delete process.env.LMS_PRINT_AGENT_SECRET;
      else process.env.LMS_PRINT_AGENT_SECRET = value;
      for (const h of [pending, done, failed]) {
        const res = makeRes();
        await call(h, makeReq({ auth: `Bearer ${value ?? ""}`, lms: lms(), body: { code: "other" } }), res);
        expect(res.status).toHaveBeenCalledWith(503);
      }
    }
    expect(mockPending).not.toHaveBeenCalled();
  });

  it("refuse an admin session, a wrong secret and another route's secret", async () => {
    process.env.KLEAR_OPS_FEED_SECRET = "f".repeat(48);
    for (const req of [
      makeReq({ session: true, lms: lms() }),
      makeReq({ auth: "Bearer wrong", lms: lms() }),
      makeReq({ auth: `Bearer ${"f".repeat(48)}`, lms: lms() }),
    ]) {
      for (const h of [pending, done, failed]) {
        const res = makeRes();
        await call(h, { ...req, body: { code: "other" } }, res);
        expect(res.status).toHaveBeenCalledWith(401);
      }
    }
    expect(mockPending).not.toHaveBeenCalled();
  });

  it("closes both routes when the agent's secret equals another secret", async () => {
    process.env.KLEAR_OPS_FEED_SECRET = SECRET;
    const res = makeRes();
    await call(pending, makeReq({ auth: `Bearer ${SECRET}` }), res);
    expect(res.status).toHaveBeenCalledWith(503);
  });

  it("sends the cards, and only a fixed sentence on a failure", async () => {
    mockPending.mockResolvedValueOnce([{ print_id: "labprint_1", card: { job_id: "labjob_1" } as never }]);
    let res = makeRes();
    await call(pending, makeReq({ auth: `Bearer ${SECRET}` }), res);
    expect(res.json).toHaveBeenCalledWith({ cards: [{ print_id: "labprint_1", card: { job_id: "labjob_1" } }] });

    mockPending.mockRejectedValueOnce(new Error("select sph_right from lab_job"));
    res = makeRes();
    await call(pending, makeReq({ auth: `Bearer ${SECRET}` }), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(res.json.mock.calls)).not.toMatch(/sph/);

    res = makeRes();
    await call(pending, makeReq({ auth: `Bearer ${SECRET}`, query: { limit: "50" } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("takes only a fixed failure code, never free text", async () => {
    const l = lms();
    for (const body of [{}, { code: "the printer jammed on Mrs X's card" }, { code: 3 }]) {
      const res = makeRes();
      await call(failed, makeReq({ auth: `Bearer ${SECRET}`, lms: l, body }), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(l.markCardFailed).not.toHaveBeenCalled();
    const res = makeRes();
    await call(failed, makeReq({ auth: `Bearer ${SECRET}`, lms: l, body: { code: "paper_out" } }), res);
    expect(l.markCardFailed).toHaveBeenCalledWith("labprint_1", "paper_out");
    expect(res.json).toHaveBeenCalledWith({ print_id: "labprint_1", failed: true });
  });

  it("answers 404 for a card that was never sent", async () => {
    const l = { markCardDone: jest.fn().mockResolvedValue(false) };
    const res = makeRes();
    await call(done, makeReq({ auth: `Bearer ${SECRET}`, lms: l }), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
