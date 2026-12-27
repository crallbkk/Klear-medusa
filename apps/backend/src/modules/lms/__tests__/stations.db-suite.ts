import type LmsModuleService from "../service";
import { ProductionError, offeredActions, type ProductionAction } from "../production";
import type { BuildPacketResult } from "../types";
import { pieces, printCard, sql } from "./db-harness";

// Spec PHASE-1-SPEC.md 10.8 and 10.13: the lens scan at the writer, and the
// eyes a replacement is for, against the real schema.

const RX = {
  sph_right: -2, cyl_right: -0.5, axis_right: 90, add_right: null, pd_right: 31,
  sph_left: -2.25, cyl_left: 0, axis_left: null, add_left: null, pd_left: 31,
};
const R = "LENS-SV-156-M200-M050";
const L = "LENS-SV-156-M225-M000";

const built = (orderId: string, rx: object = {}): BuildPacketResult => ({
  outcome: "ok",
  packet: {
    job_ref: `klear-${orderId}`,
    klear_order_id: orderId,
    frame_sku: "KLR-1",
    lens_type: "single_vision",
    lens_index: 1.56,
    coating_addons: [],
    prescription: { ...RX, ...rx } as never,
    customer: {
      name: "A B",
      phone: "+66800000000",
      delivery_address: { line1: "x", city: "c", province: "p", postal_code: "10110", country_code: "TH" },
    },
    submitted_at: "2026-12-10T00:00:00.000Z",
  },
});

let n = 0;

/** Run inside the one runner in lms.db.spec.ts. */
export function stationsSuite(service: LmsModuleService): void {
  async function act(jobId: string, action: ProductionAction, detail?: Record<string, unknown>) {
    const [job] = await sql<{ stage_version: number }>(`select stage_version from lab_job where id = $1`, [jobId]);
    if (action === "PRINTED") await printCard(jobId);
    const system = action === "RX_CHANGED" || action === "CANCELLED";
    return service.applyProductionAction({
      job_id: jobId,
      action,
      idempotency_key: `stations-${++n}-${Date.now()}`,
      expected_version: system ? undefined : job.stage_version,
      actor: system ? { type: "system", id: "test" } : { type: "user", id: "user_lab_1" },
      detail,
    });
  }
  const refusal = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
    try {
      await p;
    } catch (err) {
      if (err instanceof ProductionError) return { code: err.code, message: err.message };
      throw err;
    }
    return { code: "accepted", message: "" };
  };
  const printed = async (orderId: string, rx: object = {}) => {
    const job = (await service.createFromBuild(built(orderId, rx)))!;
    await act(job.id, "PRINTED");
    return job.id;
  };
  const row = async (id: string) =>
    (
      await sql<{ stage: string; reissue_eyes: string[] | null; next_issue_reason: string }>(
        `select stage, reissue_eyes, next_issue_reason from lab_job where id = $1`,
        [id],
      )
    )[0];
  const usage = (id: string) =>
    sql<{ sku: string; eye: string | null; reason: string; qty: number }>(
      `select sku, eye, reason, qty from lab_usage where lab_job_id = $1 order by created_at, id`,
      [id],
    );

  describe("the lens scan at Pick (spec 6.5)", () => {
    it("refuses every lens that is not this job's, books nothing, and does not say which lens is right", async () => {
      const id = await printed("order_st1");
      for (const lenses of [
        pieces(R, "LENS-SV-156-M250-M000"),
        pieces("LENS-SV-167-M200-M050", L),
        pieces(L, R),
        pieces(R),
        [{ eye: "L", sku: L }],
        [R, L],
      ]) {
        const said = await refusal(act(id, "LENS_ISSUED", { lenses }));
        expect([lenses, said.code]).toEqual([lenses, "invalid_detail"]);
        expect(said.message).not.toMatch(/LENS-|M2\d\d/);
      }
      expect((await row(id)).stage).toBe("printed");
      expect(await usage(id)).toEqual([]);
    });

    it("issues the right pair, with each lens's eye on its row and in the history", async () => {
      const id = await printed("order_st2");
      const { event } = await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      expect(event.detail).toEqual({ lenses: pieces(R, L), reason: "order" });
      expect((await usage(id)).sort((a, b) => (a.eye! < b.eye! ? 1 : -1))).toEqual([
        { sku: R, eye: "R", reason: "order", qty: -1 },
        { sku: L, eye: "L", reason: "order", qty: -1 },
      ]);
    });

    it("issues the same lens twice when both eyes need it", async () => {
      const id = await printed("order_st3", { sph_left: -2, cyl_left: -0.5, axis_left: 80 });
      await act(id, "LENS_ISSUED", { lenses: pieces(R, R) });
      expect((await usage(id)).map((u) => [u.sku, u.eye]).sort()).toEqual([[R, "L"], [R, "R"]]);
    });

    it("issues nothing from a packet the lab could not be shown", async () => {
      const id = await printed("order_st4");
      for (const change of [`status = 'pending_rx'`, `status = 'failed'`, `status = 'queued', rx_redacted_at = now()`]) {
        await sql(`update lab_job set ${change} where id = $1`, [id]);
        expect((await refusal(act(id, "LENS_ISSUED", { lenses: pieces(R, L) }))).code).toBe("not_allowed");
      }
      expect(await usage(id)).toEqual([]);
    });
  });

  describe("the eyes a replacement is for (spec 6.5.2)", () => {
    it("after one spoiled lens takes that eye's lens only, then both again for a new job", async () => {
      const id = await printed("order_st5");
      await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      await act(id, "LENS_SPOILED", { reason: "chipped", eyes: ["L"] });
      expect(await row(id)).toMatchObject({ stage: "printed", reissue_eyes: ["L"] });
      for (const lenses of [pieces(R), pieces(R, L)]) {
        expect((await refusal(act(id, "LENS_ISSUED", { lenses }))).code).toBe("invalid_detail");
      }
      // The good lens is in the tray: the job cannot go to an outside lab,
      // and is not offered it.
      const offered = offeredActions((await service.retrieveLabJob(id)) as never);
      expect([offered.includes("SENT_TO_LAB"), offered.includes("LENS_ISSUED")]).toEqual([false, true]);
      expect((await refusal(act(id, "SENT_TO_LAB", { vendor: "Lab One", quoted_satang: 1 }))).code).toBe("not_allowed");
      await act(id, "LENS_ISSUED", { lenses: [{ eye: "L", sku: L }] });
      expect(await row(id)).toMatchObject({ stage: "lens_issued", reissue_eyes: null });
      expect((await usage(id)).slice(2)).toEqual([{ sku: L, eye: "L", reason: "spoilage_replacement", qty: -1 }]);
    });

    it("after a one-eye remake takes that eye; with both eyes to replace it may go to an outside lab", async () => {
      const id = await printed("order_st6");
      await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      await act(id, "EDGED");
      await act(id, "MOUNTED");
      await act(id, "QC_FAILED", { reason: "R axis" });
      await act(id, "REMAKE_STARTED", { cause: "marked wrong", eyes: ["R"] });
      expect((await row(id)).reissue_eyes).toEqual(["R"]);
      await act(id, "LENS_ISSUED", { lenses: pieces(R) });
      await act(id, "LENS_SPOILED", { reason: "dropped", eyes: ["L", "R"] });
      expect((await row(id)).reissue_eyes).toEqual(["R", "L"]);
      await act(id, "SENT_TO_LAB", { vendor: "Lab One", quoted_satang: 1 });
      expect(await row(id)).toMatchObject({ stage: "sent_to_lab", reissue_eyes: null });
    });

    it("replaces a pair only, never one lens, on a job no stock lens can be issued for", async () => {
      const job = (await service.createFromBuild({
        ...built("order_st9"),
        packet: { ...(built("order_st9") as { packet: object }).packet, lens_type: "progressive_standard", prescription: { ...RX, add_right: 2, add_left: 2 } },
      } as never))!;
      await sql(`update lab_job set stage = 'qc_failed' where id = $1`, [job.id]);
      expect((await refusal(act(job.id, "REMAKE_STARTED", { cause: "c", eyes: ["R"] }))).code).toBe("invalid_detail");
      expect((await row(job.id)).stage).toBe("qc_failed");
      await act(job.id, "REMAKE_STARTED", { cause: "c", eyes: ["R", "L"] });
      await act(job.id, "SENT_TO_LAB", { vendor: "Lab One", quoted_satang: 1 });
      expect((await row(job.id)).stage).toBe("sent_to_lab");
    });

    it("carries a one-eye warranty remake through to the issue, and wants both when the prescription was fetched again", async () => {
      const id = await printed("order_st10");
      await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      await sql(`update lab_job set stage = 'delivered' where id = $1`, [id]);
      await act(id, "REMAKE_STARTED", { cause: "scratched", eyes: ["L"] });
      await act(id, "LENS_ISSUED", { lenses: [{ eye: "L", sku: L }] });
      expect((await usage(id)).slice(2)).toEqual([{ sku: L, eye: "L", reason: "remake", qty: -1 }]);

      await sql(`update lab_job set stage = 'delivered' where id = $1`, [id]);
      await service.redactJobRx(id);
      const restore = async (eyes: string[]) => {
        const job = await service.retrieveLabJob(id);
        return service.applyProductionAction({
          job_id: id,
          action: "REMAKE_STARTED",
          idempotency_key: `stations-restore-${++n}-${Date.now()}`,
          expected_version: job.stage_version,
          actor: { type: "user", id: "user_ops" },
          detail: { cause: "scratched", eyes },
          restore_packet: (built("order_st10", { sph_right: -3 }) as unknown as { packet: never }).packet,
        });
      };
      expect((await refusal(restore(["L"]))).code).toBe("invalid_detail");
      expect((await row(id)).stage).toBe("delivered");
      await restore(["R", "L"]);
      expect(await row(id)).toMatchObject({ stage: "printed", reissue_eyes: ["R", "L"] });
    });

    it("issues both eyes, as a remake, when the prescription changes with one lens in the tray", async () => {
      const id = await printed("order_st7");
      await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      await act(id, "LENS_SPOILED", { reason: "chipped", eyes: ["L"] });
      await act(id, "RX_CHANGED");
      expect(await row(id)).toEqual({ stage: "ready", reissue_eyes: null, next_issue_reason: "remake" });
      await service.updateJobFromBuild(id, built("order_st7", { sph_right: -3 }));
      await act(id, "PRINTED");
      const pair = pieces("LENS-SV-156-M300-M050", L);
      expect((await refusal(act(id, "LENS_ISSUED", { lenses: [pair[1]] }))).code).toBe("invalid_detail");
      // The old prescription's lens is not this job's any more.
      expect((await refusal(act(id, "LENS_ISSUED", { lenses: pieces(R, L) }))).code).toBe("invalid_detail");
      await act(id, "LENS_ISSUED", { lenses: pair });
      expect((await usage(id)).slice(2).map((u) => u.reason)).toEqual(["remake", "remake"]);
    });

    it("puts back the lens issued for the eye named, and only one from the latest issue", async () => {
      const id = await printed("order_st8");
      await act(id, "LENS_ISSUED", { lenses: pieces(R, L) });
      await act(id, "LENS_SPOILED", { reason: "chipped", eyes: ["L"] });
      await act(id, "LENS_ISSUED", { lenses: [{ eye: "L", sku: L }] });
      await act(id, "CANCELLED");
      for (const eyes of [["R"], ["R", "L"]]) {
        expect((await refusal(act(id, "LENS_RETURNED_UNUSED", { eyes }))).code).toBe("not_allowed");
      }
      await act(id, "LENS_RETURNED_UNUSED", { eyes: ["L"] });
      expect((await usage(id)).filter((u) => u.qty > 0)).toEqual([{ sku: L, eye: "L", reason: "return_unused", qty: 1 }]);
    });

    it("handles lenses issued before the eye was recorded: both go back, one only when they are the same", async () => {
      // What the writer left before this change: usage rows with no eye.
      const older = async (orderId: string, right: string, left: string) => {
        const id = (await service.createFromBuild(built(orderId)))!.id;
        await sql(
          `insert into production_event (id, lab_job_id, seq, action, from_stage, to_stage, idempotency_key, actor_type, actor_id, detail)
           values ($1, $2, 2, 'LENS_ISSUED', 'printed', 'lens_issued', $1, 'user', 'u', $3)`,
          [`prodevt_${orderId}`, id, JSON.stringify({ lenses: [right, left], reason: "order" })],
        );
        for (const [i, sku] of [right, left].entries()) {
          await sql(
            `insert into lab_usage (id, lab_job_id, production_event_id, sku, reason, qty, entered_on)
             values ($1, $2, $3, $4, 'order', -1, '2026-12-01')`,
            [`labuse_${orderId}_${i}`, id, `prodevt_${orderId}`, sku],
          );
        }
        await sql(`update lab_job set stage = 'lens_issued', stage_version = 2, event_seq = 2 where id = $1`, [id]);
        await act(id, "CANCELLED");
        return id;
      };
      const differ = await older("order_old1", R, L);
      expect((await refusal(act(differ, "LENS_RETURNED_UNUSED", { eyes: ["L"] }))).code).toBe("not_allowed");
      await act(differ, "LENS_RETURNED_UNUSED", { eyes: ["R", "L"] });
      const back = (await usage(differ)).filter((u) => u.qty > 0);
      expect(back.map((u) => u.sku).sort()).toEqual([R, L].sort());
      // Which was which was never recorded, and the rows do not guess.
      expect(back.map((u) => u.eye)).toEqual([null, null]);
      const same = await older("order_old2", R, R);
      await act(same, "LENS_RETURNED_UNUSED", { eyes: ["L"] });
      expect((await usage(same)).filter((u) => u.qty > 0).map((u) => u.sku)).toEqual([R]);
    });
  });

  describe("which jobs Pick can start", () => {
    it("lists a job only while a printed card matches its packet", async () => {
      const ready = async (o: string) => (await service.createFromBuild(built(o)))!.id;
      const [none, card, changed] = [await ready("order_c1"), await ready("order_c2"), await ready("order_c3")];
      await printCard(card);
      await printCard(changed);
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [changed]);
      const ids = [none, card, changed];
      expect([...(await service.jobsWithPrintedCard(ids))]).toEqual([card]);
      for (const id of ids) {
        // The list and the writer's own question agree.
        const job = await service.retrieveLabJob(id);
        expect(await service.hasPrintedCard(id, job.packet_snapshot as never)).toBe(id === card);
      }
      expect((await service.jobsWithPrintedCard([])).size).toBe(0);
    });
  });
}
