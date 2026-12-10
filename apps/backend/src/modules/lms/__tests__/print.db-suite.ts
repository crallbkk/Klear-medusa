import type { MedusaContainer } from "@medusajs/framework/types";
import type LmsModuleService from "../service";
import { LMS_MODULE } from "../service";
import { ensureCards, pendingCards, queueCardFor } from "../print-queue";
import type { BuildPacketResult, LabJobPacket } from "../types";
import { sql } from "./db-harness";

// Spec PHASE-1-SPEC.md 10.2: the print flow against the real schema.

const RX = {
  sph_right: -2,
  sph_left: -2.25,
  cyl_right: -0.5,
  cyl_left: 0,
  axis_right: 90,
  axis_left: null,
  add_right: null,
  add_left: null,
  pd_right: 31,
  pd_left: 31,
};
const PACKET: LabJobPacket = {
  job_ref: "klear-order_p",
  klear_order_id: "order_p",
  frame_sku: "KLR-1",
  lens_type: "single_vision",
  lens_index: 1.56,
  coating_addons: [],
  prescription: RX as never,
  customer: {
    name: "A B",
    phone: "+66800000000",
    delivery_address: { line1: "x", city: "c", province: "p", postal_code: "10110", country_code: "TH" },
  },
  submitted_at: "2026-12-10T00:00:00.000Z",
};

const TRACED = "prod_traced";

/** The container `pendingCards` needs: the module, and Query answering
 *  the frame's trace slot. */
function containerFor(service: LmsModuleService): MedusaContainer {
  return {
    resolve: (key: string) => {
      if (key === LMS_MODULE) return service;
      if (key === "query") {
        return {
          graph: async ({ filters }: { filters: { id: string[] } }) => ({
            data: filters.id.map((id) => ({ id, title: "Round", metadata: id === TRACED ? { edger_trace_slot: 17 } : {} })),
          }),
        };
      }
      throw new Error(`unexpected resolve(${key})`);
    },
  } as unknown as MedusaContainer;
}

export function printSuite(service: LmsModuleService): void {
  describe("job cards (spec 3, 4)", () => {
    const container = () => containerFor(service);
    let n = 0;
    async function readyJob(frame: string | null = TRACED, packet: Partial<LabJobPacket> = {}): Promise<string> {
      const orderId = `order_p${++n}`;
      const build: BuildPacketResult = {
        outcome: "ok",
        packet: { ...PACKET, ...packet, klear_order_id: orderId, job_ref: `klear-${orderId}` },
        frame_product_id: frame,
      };
      return (await service.createFromBuild(build))!.id;
    }
    const cardsOf = (jobId: string) =>
      sql<{ id: string; kind: string; status: string; attempts: number }>(
        `select id, kind, status, attempts from lab_print where lab_job_id = $1 order by created_at, id`,
        [jobId],
      );
    const printsOf = async (jobId: string) =>
      (await sql<{ n: string }>(`select count(*) as n from production_event where lab_job_id = $1 and action = 'PACKET_PRINTED'`, [jobId]))[0].n;
    const poll = () => pendingCards(container(), new Date());
    const mine = <T extends { card: { job_id: string } }>(cards: T[], jobId: string): T[] => cards.filter((c) => c.card.job_id === jobId);
    const stageOf = async (jobId: string) =>
      (await sql<{ stage: string; stage_version: number }>(`select stage, stage_version from lab_job where id = $1`, [jobId]))[0];

    it("gives a paid order exactly one card, recorded once, and leaves the job at ready", async () => {
      const jobId = await readyJob();
      // Two polls at once queue one card.
      const [a, b] = await Promise.all([poll(), poll()]);
      expect(mine([...a, ...b], jobId)).toHaveLength(1);
      expect(await cardsOf(jobId)).toEqual([expect.objectContaining({ kind: "auto", status: "fetched" })]);
      expect(await printsOf(jobId)).toBe("1");
      expect((await stageOf(jobId)).stage).toBe("ready");

      // A rewrite of the row that does not change the packet (a Retry sets
      // a new submitted_at) does not void it or queue another.
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{submitted_at}', '"2026-12-11T00:00:00.000Z"'), updated_at = now() where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect(await cardsOf(jobId)).toHaveLength(1);
    });

    it("records a card re-offered after a timeout once, and done twice changes nothing more", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await sql(`update lab_print set fetched_at = now() - interval '3 minutes' where id = $1`, [first.print_id]);
      const again = mine(await poll(), jobId);
      expect(again.map((c) => c.print_id)).toEqual([first.print_id]);
      expect(await printsOf(jobId)).toBe("1");
      expect(await service.markCardDone(first.print_id)).toBe(true);
      expect(await service.markCardDone(first.print_id)).toBe(true);
      expect(await cardsOf(jobId)).toEqual([expect.objectContaining({ status: "done" })]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
    });

    it("prints no card for a frame with no trace slot, or a lens Klear does not stock", async () => {
      const untraced = await readyJob("prod_plain");
      const unstocked = await readyJob(TRACED, { prescription: { ...RX, sph_left: -12 } as never });
      const sent = await poll();
      expect(mine(sent, untraced)).toHaveLength(0);
      expect(mine(sent, unstocked)).toHaveLength(0);
      expect(await cardsOf(untraced)).toHaveLength(0);
    });

    it("voids the card of a changed prescription, sends nothing in the window, then queues a replacement", async () => {
      const jobId = await readyJob();
      await poll();
      // The changed-prescription window: back to waiting, old packet stored.
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["void"]);
      // The new packet is stored.
      await sql(
        `update lab_job set status = 'queued', packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`,
        [jobId],
      );
      const sent = mine(await poll(), jobId);
      expect(sent).toHaveLength(1);
      expect(sent[0].card.replaces_earlier).toBe(true);
      expect((await cardsOf(jobId)).map((c) => [c.kind, c.status])).toEqual([
        ["auto", "void"],
        ["replacement", "fetched"],
      ]);
      // The old card was printed and voided: replace it (spec 3.1.6.1).
      const flags = await service.cardFlagsOf([jobId], new Date());
      expect(flags.get(jobId)).toMatchObject({ card_replace: true });
    });

    it("holds a card back while the job is held, and prints it after release", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      await service.applyProductionAction({
        job_id: jobId, action: "HOLD", idempotency_key: `hold-key-${n}`, actor: { type: "user", id: "u" }, detail: { reason: "customer called" },
      });
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["waiting"]);
      await service.applyProductionAction({
        job_id: jobId, action: "RELEASE", idempotency_key: `release-key-${n}`, actor: { type: "user", id: "u" },
      });
      expect(mine(await poll(), jobId)).toHaveLength(1);
    });

    it("voids a cancelled job's card; a printed one waits to be shredded until CARD_DESTROYED", async () => {
      const jobId = await readyJob();
      await poll();
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel:${jobId}`, actor: { type: "system", id: "t" } });
      await poll();
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["void"]);
      expect(await service.cancelledJobsWithCardToShred()).toContain(jobId);
      expect((await service.cardFlagsOf([jobId], new Date())).get(jobId)).toMatchObject({ card_shred: true });

      await service.applyProductionAction({ job_id: jobId, action: "CARD_DESTROYED", idempotency_key: `shred-key-${n}`, actor: { type: "user", id: "u" } });
      expect(await service.cancelledJobsWithCardToShred()).not.toContain(jobId);
      expect((await service.cardFlagsOf([jobId], new Date())).get(jobId)).toMatchObject({ card_shred: false });
    });

    it("offers a failed card again up to 5 times, then flags it for a person", async () => {
      const jobId = await readyJob();
      for (let i = 0; i < 5; i++) {
        const [card] = mine(await poll(), jobId);
        expect(card).toBeDefined();
        expect(await service.markCardFailed(card.print_id, "paper_out")).toBe(true);
      }
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "failed", attempts: 5 });
      expect((await service.cardFlagsOf([jobId], new Date())).get(jobId)).toMatchObject({ card_not_printed: true, card_failure_code: "paper_out" });
      // Still one record of the print: every re-offer used the same key.
      expect(await printsOf(jobId)).toBe("1");
    });

    it("prints a reprint at a later stage, and never re-queues the first card once the job left ready", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      const { stage_version } = await stageOf(jobId);
      await service.applyProductionAction({
        job_id: jobId, action: "PRINTED", idempotency_key: `printed-key-${n}`, expected_version: stage_version, actor: { type: "user", id: "u" },
      });
      expect(await queueCardFor(container(), jobId, "reprint", "lost", "user_ops_1")).not.toBeNull();
      // A second request while one waits queues nothing more.
      expect(await queueCardFor(container(), jobId, "reprint", "lost", "user_ops_1")).toBeNull();
      // Who asked is kept with the card.
      expect(
        (await sql<{ requested_by: string }>(`select requested_by from lab_print where lab_job_id = $1 and kind = 'reprint'`, [jobId]))[0],
      ).toEqual({ requested_by: "user_ops_1" });
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => c.card.kind)).toEqual(["reprint"]);
      expect((await cardsOf(jobId)).map((c) => c.kind)).toEqual(["auto", "reprint"]);
    });

    const person = { type: "user" as const, id: "u" };
    const flagsOf = async (jobId: string) => (await service.cardFlagsOf([jobId], new Date())).get(jobId);
    const moveTo = (jobId: string, stage: string) =>
      sql(`update lab_job set stage = $2, stage_since = now(), stage_version = stage_version + 1 where id = $1`, [jobId, stage]);
    const apply = async (jobId: string, action: Parameters<typeof service.applyProductionAction>[0]["action"], detail?: Record<string, unknown>) => {
      const { stage_version } = await stageOf(jobId);
      return service.applyProductionAction({
        job_id: jobId, action, idempotency_key: `${action}-key-${jobId}-${stage_version}`, expected_version: stage_version, actor: person, detail,
      });
    };

    it("a reprint after a failed one closes it, and every poll still answers (round-1 blocker)", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "edged");
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      const [r1] = mine(await poll(), jobId);
      expect(await service.markCardFailed(r1.print_id, "other")).toBe(true);
      // Pressed again while the failed one could still be re-offered.
      expect(await queueCardFor(container(), jobId, "reprint", "damaged", "u")).not.toBeNull();
      const sent = mine(await poll(), jobId);
      expect(sent).toHaveLength(1);
      expect(sent[0].print_id).not.toBe(r1.print_id);
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => [c.kind, c.status])).toEqual([
        ["auto", "done"],
        ["reprint", "void"],
        ["reprint", "fetched"],
      ]);
    });

    it("a card that failed 5 times is closed when a reprint prints, and is never asked to be shredded", async () => {
      const jobId = await readyJob();
      for (let i = 0; i < 5; i++) {
        const [card] = mine(await poll(), jobId);
        await service.markCardFailed(card.print_id, "paper_out");
      }
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: true });
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      const [reprint] = mine(await poll(), jobId);
      await service.markCardDone(reprint.print_id);
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: false, card_shred: false, card_replace: false });
      // The bench moves the job on: nothing to find, and no second card.
      await moveTo(jobId, "printed");
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false, card_not_printed: false });
    });

    it("a card that never printed is not replaced: the next card is a first card and nothing is to be found", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      // Printer down: the card never left. The prescription changes.
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => [c.card.kind, c.card.replaces_earlier])).toEqual([["auto", false]]);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
    });

    it("a sent card whose done was lost is closed as printed when the job moves on, not flagged to shred", async () => {
      const jobId = await readyJob();
      mine(await poll(), jobId);
      await moveTo(jobId, "printed");
      await poll();
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["done"]);
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
    });

    it("prints a card for a warranty remake started on the job screen (REMAKE_STARTED through /actions)", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "delivered");
      await apply(jobId, "REMAKE_STARTED", { cause: "lens cracked" });
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => c.card.kind)).toEqual(["warranty_remake"]);
      // Once only.
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => c.kind)).toEqual(["auto", "warranty_remake"]);
    });

    it("never sends a blanked prescription, and blanks the card hashes too", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      await sql(`update lab_job set rx_redacted_at = now(), packet_snapshot = jsonb_set(packet_snapshot, '{prescription}', 'null') where id = $1`, [jobId]);
      // A claim made after the blanking is refused even before the poll voids it.
      const [card] = await cardsOf(jobId);
      expect(await service.markCardFetched(card.id)).toBe(false);
      expect(await service.redactPrintHashes()).toBeGreaterThanOrEqual(1);
      expect(
        await sql<{ packet_hash: string; status: string }>(`select packet_hash, status from lab_print where lab_job_id = $1`, [jobId]),
      ).toEqual([{ packet_hash: "redacted", status: "void" }]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
    });

    it("a prescription sent later gets one first card once it lands", async () => {
      const jobId = await readyJob();
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect(await cardsOf(jobId)).toHaveLength(0);
      await sql(`update lab_job set status = 'queued' where id = $1`, [jobId]);
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => c.card.kind)).toEqual(["auto"]);
    });

    it("clears Replace card once the old card is shredded, even if shredded before the new card queued", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      await poll();
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
      await apply(jobId, "CARD_DESTROYED");
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      await sql(`update lab_job set status = 'queued', packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(1);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      // done on a card voided after it was sent keeps it void.
      await service.markCardDone(first.print_id);
      expect((await cardsOf(jobId))[0].status).toBe("void");
    });

    it("a job cancelled after Pack has nothing to shred: Pack shredded its card", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      await apply(jobId, "PACKED");
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel-packed:${jobId}`, actor: { type: "system", id: "t" } });
      expect(await service.cancelledJobsWithCardToShred()).not.toContain(jobId);
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
    });

    it("tells the board when the agent last asked for work", async () => {
      await poll();
      const last = await service.printAgentLastPoll();
      expect(last).toBeInstanceOf(Date);
      expect(Date.now() - last!.getTime()).toBeLessThan(60_000);
    });
  });
}
