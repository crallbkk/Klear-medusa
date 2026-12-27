import type { MedusaContainer } from "@medusajs/framework/types";
import type LmsModuleService from "../service";
import { LMS_MODULE } from "../service";
import { ensureCards, pendingCards, queueCardFor, sweepCards } from "../print-queue";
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

    it("holds the card back in a changed prescription's window, then voids it and queues a replacement", async () => {
      const jobId = await readyJob();
      await poll();
      // The changed-prescription window: back to waiting, old packet stored.
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      await sql(`update lab_print set fetched_at = fetched_at - interval '3 minutes' where lab_job_id = $1`, [jobId]);
      // Due for a re-offer, but held back: nothing goes out in the window.
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["fetched"]);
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
        expect(await service.markCardFailed(card.print_id, "other")).toBe(true);
      }
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "failed", attempts: 5 });
      expect((await service.cardFlagsOf([jobId], new Date())).get(jobId)).toMatchObject({ card_not_printed: true, card_failure_code: "other" });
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
        await service.markCardFailed(card.print_id, "other");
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
      await apply(jobId, "REMAKE_STARTED", { cause: "lens cracked", eyes: ["R", "L"] });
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
      expect(await service.markCardFetched(card.id, new Date(0))).toBe(false);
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

    it("asks to replace a printed card once the changed prescription lands, and clears once it is shredded", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      await poll();
      // In the window the job is in "waiting for prescription"; its card is kept.
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      expect((await cardsOf(jobId)).map((c) => c.status)).toEqual(["done"]);
      await sql(`update lab_job set status = 'queued', packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => [c.card.kind, c.card.replaces_earlier])).toEqual([["replacement", true]]);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
      await apply(jobId, "CARD_DESTROYED");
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

    it("a printed card survives a hand-off failure and a Retry of the same packet: no flag, no second card (round-2 blocker)", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await sql(`update lab_job set status = 'failed' where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
      // Retry stores the same packet with a new submitted_at.
      await sql(
        `update lab_job set status = 'queued', packet_snapshot = jsonb_set(packet_snapshot, '{submitted_at}', '"2026-12-12T00:00:00.000Z"') where id = $1`,
        [jobId],
      );
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).map((c) => [c.kind, c.status])).toEqual([["auto", "done"]]);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false, card_not_printed: false });
    });

    it("a reprint pressed for a warranty remake is its card: no second warranty card", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "delivered");
      await apply(jobId, "REMAKE_STARTED", { cause: "lens cracked", eyes: ["R", "L"] });
      const [warranty] = mine(await poll(), jobId);
      await service.markCardFailed(warranty.print_id, "other");
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => c.card.kind)).toEqual(["reprint"]);
      expect(mine(await poll(), jobId)).toHaveLength(0);
    });

    it("a printer out of paper or offline does not use up the card's 5 attempts", async () => {
      const jobId = await readyJob();
      for (let i = 0; i < 7; i++) {
        const [card] = mine(await poll(), jobId);
        expect(card).toBeDefined();
        await service.markCardFailed(card.print_id, i % 2 ? "offline" : "paper_out");
      }
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "failed", attempts: 0 });
      expect(mine(await poll(), jobId)).toHaveLength(1);
    });

    it("a card whose first send may have printed stays on paper when a re-offer fails", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      // done lost; offered again after the wait, and that send fails.
      await sql(`update lab_print set fetched_at = fetched_at - interval '3 minutes' where id = $1`, [card.print_id]);
      expect(mine(await poll(), jobId).map((c) => c.print_id)).toEqual([card.print_id]);
      await service.markCardFailed(card.print_id, "paper_out");
      expect(
        (await sql<{ on_paper: boolean; sends: number; failures: number }>(`select on_paper, sends, failures from lab_print where id = $1`, [card.print_id]))[0],
      ).toEqual({ on_paper: true, sends: 2, failures: 1 });
      // A card that only ever failed is not on paper.
      const other = await readyJob();
      const [o] = mine(await poll(), other);
      await service.markCardFailed(o.print_id, "offline");
      expect((await sql<{ on_paper: boolean }>(`select on_paper from lab_print where id = $1`, [o.print_id]))[0].on_paper).toBe(false);
    });

    it("a printed card closes an older card of the job that is still failed", async () => {
      const jobId = await readyJob();
      const [auto] = mine(await poll(), jobId);
      // Ops reprint while the first card is out; then the first one fails.
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      await service.markCardFailed(auto.print_id, "other");
      // The failed first card steps aside for the reprint.
      const [reprint] = mine(await poll(), jobId);
      expect(reprint.card.kind).toBe("reprint");
      expect((await cardsOf(jobId)).find((c) => c.kind === "auto")!.status).toBe("failed");
      await service.markCardDone(reprint.print_id);
      expect((await cardsOf(jobId)).find((c) => c.kind === "auto")!.status).toBe("void");
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: false, card_shred: false });
    });

    it("never re-sends a failed card beside a live one of its kind, nor claims for a cancelled or changed job", async () => {
      const jobId = await readyJob();
      const { packet_hash } = (await sql<{ packet_hash: string }>(`select 'x' as packet_hash`))[0];
      const [job] = await sql<{ updated_at: Date }>(`select updated_at from lab_job where id = $1`, [jobId]);
      await sql(
        `insert into lab_print (id, lab_job_id, kind, status, packet_hash, attempts, created_at, updated_at)
         values ('labprint_failedA', $1, 'reprint', 'failed', $2, 1, now(), now()), ('labprint_waitB', $1, 'reprint', 'waiting', $2, 0, now(), now())`,
        [jobId, packet_hash],
      );
      expect(await service.markCardFetched("labprint_failedA", job.updated_at)).toBe(false);
      expect(await service.markCardFetched("labprint_waitB", job.updated_at)).toBe(true);
      // The job row changed since it was read: refused.
      const other = await readyJob();
      await ensureCards(container());
      const [card] = await cardsOf(other);
      expect(await service.markCardFetched(card.id, new Date(0))).toBe(false);
      // Cancelled: refused.
      const [o] = await sql<{ updated_at: Date }>(`select updated_at from lab_job where id = $1`, [other]);
      await sql(`update lab_job set stage = 'cancelled' where id = $1`, [other]);
      expect(await service.markCardFetched(card.id, o.updated_at)).toBe(false);
    });

    it("blanks the hash of every card of a blanked job, printed ones included, and only those", async () => {
      const blanked = await readyJob();
      const [printed] = mine(await poll(), blanked);
      await service.markCardDone(printed.print_id);
      const kept = await readyJob();
      await ensureCards(container());
      await sql(`update lab_job set rx_redacted_at = now() where id = $1`, [blanked]);
      await service.redactPrintHashes();
      expect(await sql(`select packet_hash, status from lab_print where lab_job_id = $1`, [blanked])).toEqual([
        { packet_hash: "redacted", status: "done" },
      ]);
      const [k] = await sql<{ packet_hash: string; status: string }>(`select packet_hash, status from lab_print where lab_job_id = $1`, [kept]);
      expect(k.packet_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(k.status).toBe("waiting");
      // And no card is queued for a blanked job.
      expect(await service.queueCard(blanked, "reprint", "h")).toBeNull();
    });

    it("never sends a reprint once the job is packed: it is voided, and nothing asks to shred it", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      // Queued while the printer is down; the job is packed before it is back.
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      await apply(jobId, "PACKED");
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId)).find((c) => c.kind === "reprint")!.status).toBe("void");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false, card_replace: false, card_not_printed: false });
    });

    it("the minute sweep flags a printed card to replace while the agent is not polling", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false });
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
    });

    it("a card shredded on a cancelled job before the sweep voids it stays shredded", async () => {
      const jobId = await readyJob();
      mine(await poll(), jobId);
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel-sweep:${jobId}`, actor: { type: "system", id: "t" } });
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: true });
      expect(await service.cancelledJobsWithCardToShred()).toContain(jobId);
      await apply(jobId, "CARD_DESTROYED");
      await sweepCards(service, new Date());
      expect((await cardsOf(jobId))[0].status).toBe("void");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
      expect(await service.cancelledJobsWithCardToShred()).not.toContain(jobId);
    });

    it("stops sending a card after 10 sends, whatever the agent said, and flags it", async () => {
      const jobId = await readyJob();
      for (let i = 0; i < 10; i++) {
        const [card] = mine(await poll(), jobId);
        expect(card).toBeDefined();
        await service.markCardFailed(card.print_id, "offline");
      }
      expect(mine(await poll(), jobId)).toHaveLength(0);
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "failed", attempts: 0 });
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: true });
    });

    it("a held job's card is not claimed, even by a poll that read it before the hold", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      const [card] = await cardsOf(jobId);
      const [job] = await sql<{ updated_at: Date }>(`select updated_at from lab_job where id = $1`, [jobId]);
      await sql(`update lab_job set on_hold = true where id = $1`, [jobId]);
      expect(await service.markCardFetched(card.id, job.updated_at)).toBe(false);
    });

    it("a card whose re-offer failed but may be in the tray is closed as printed when the job moves on", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await sql(`update lab_print set fetched_at = fetched_at - interval '3 minutes' where id = $1`, [card.print_id]);
      mine(await poll(), jobId);
      await service.markCardFailed(card.print_id, "paper_out");
      await moveTo(jobId, "printed");
      await poll();
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "done" });
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false, card_replace: false });
    });

    it("a reprint asked for twice does not close the job's failed card", async () => {
      const jobId = await readyJob();
      const [auto] = mine(await poll(), jobId);
      expect(await queueCardFor(container(), jobId, "reprint", "lost", "u")).toBeTruthy();
      await service.markCardFailed(auto.print_id, "other");
      // The reprint is live: a second ask is refused and must change nothing.
      await service.queueCard(jobId, "reprint", "h", "lost", "u");
      expect((await cardsOf(jobId)).find((c) => c.kind === "auto")!.status).toBe("failed");
    });

    it("a replacement card printed before the old one was shredded is flagged once it goes wrong too (round-4 major)", async () => {
      const jobId = await readyJob();
      const [a] = mine(await poll(), jobId);
      await service.markCardDone(a.print_id);
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      const [b] = mine(await poll(), jobId);
      await service.markCardDone(b.print_id);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
      // B in hand, A shredded; then the customer cancels.
      await apply(jobId, "CARD_DESTROYED");
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel-b:${jobId}`, actor: { type: "system", id: "t" } });
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: true });
      expect(await service.cancelledJobsWithCardToShred()).toContain(jobId);
    });

    it("a card sent 10 times with no report is failed by the sweep, so a reprint can be queued and prints", async () => {
      const jobId = await readyJob();
      await moveTo(jobId, "edged");
      const [r] = await Promise.all([queueCardFor(container(), jobId, "reprint", "lost", "u")]);
      expect(r).toBeTruthy();
      mine(await poll(), jobId);
      await sql(`update lab_print set sends = 10, fetched_at = now() - interval '3 minutes' where lab_job_id = $1`, [jobId]);
      await sweepCards(service, new Date());
      expect((await cardsOf(jobId))[0]).toMatchObject({ status: "failed" });
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: true });
      expect(await queueCardFor(container(), jobId, "reprint", "lost", "u")).toBeTruthy();
      const [again] = mine(await poll(), jobId);
      await service.markCardDone(again.print_id);
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: false });
    });

    it("sends one card of a job at a time: a reprint pressed while the first card waits goes out after it", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      expect(mine(await poll(), jobId)).toHaveLength(1);
    });

    it("a card that printed after Pack (claimed just before) is flagged to shred", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      const [r] = mine(await poll(), jobId);
      await apply(jobId, "PACKED");
      await service.markCardDone(r.print_id);
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: true });
    });

    it("a failed card of the same packet that may be in the tray is closed as printed, not flagged to shred", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await sql(`update lab_print set fetched_at = fetched_at - interval '3 minutes' where id = $1`, [card.print_id]);
      mine(await poll(), jobId);
      await service.markCardFailed(card.print_id, "paper_out");
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      expect((await cardsOf(jobId)).find((c) => c.kind === "auto")!.status).toBe("done");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false, card_replace: false });
    });

    it("two cards of a job left sent together never lock each other: one is offered again (round-5 major)", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      await sql(`update lab_print set status = 'fetched', sends = 1, on_paper = true, fetched_at = now() - interval '3 minutes' where lab_job_id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(1);
    });

    it("a send reported failed after its card was voided clears 'may be on paper': nothing to shred", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel-v:${jobId}`, actor: { type: "system", id: "t" } });
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: true });
      expect(await service.markCardFailed(card.print_id, "paper_out")).toBe(true);
      expect((await cardsOf(jobId))[0].status).toBe("void");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
      // A replayed report changes nothing.
      expect(await service.markCardFailed(card.print_id, "paper_out")).toBe(false);
    });

    it("a card shredded after a prescription change is not asked for again when the job is cancelled", async () => {
      const jobId = await readyJob();
      const [a] = mine(await poll(), jobId);
      await service.markCardDone(a.print_id);
      await sql(`update lab_job set status = 'pending_rx' where id = $1`, [jobId]);
      await sql(`update lab_job set status = 'queued', packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
      await apply(jobId, "CARD_DESTROYED");
      await service.applyProductionAction({ job_id: jobId, action: "CANCELLED", idempotency_key: `cancel-s:${jobId}`, actor: { type: "system", id: "t" } });
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
      expect(await service.cancelledJobsWithCardToShred()).not.toContain(jobId);
    });

    it("a second done after Pack leaves a printed card done", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await service.markCardDone(card.print_id);
      await moveTo(jobId, "qc_passed");
      await apply(jobId, "PACKED");
      await service.markCardDone(card.print_id);
      expect((await cardsOf(jobId))[0].status).toBe("done");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: false });
    });

    it("a card printed after Pack keeps its delivered job on the board until shredded", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      await queueCardFor(container(), jobId, "reprint", "damaged", "u");
      const [r] = mine(await poll(), jobId);
      await apply(jobId, "PACKED");
      await service.markCardDone(r.print_id);
      await moveTo(jobId, "delivered");
      expect(await service.cancelledJobsWithCardToShred()).toContain(jobId);
      await apply(jobId, "CARD_DESTROYED");
      expect(await service.cancelledJobsWithCardToShred()).not.toContain(jobId);
    });

    it("a job sent back to ready after Pack with the same packet gets a first card again: Pack shredded the old one", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      await apply(jobId, "PACKED");
      // As RX_CHANGED from packed whose rebuild gives the same packet.
      await moveTo(jobId, "ready");
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => [c.card.kind, c.card.replaces_earlier])).toEqual([["auto", false]]);
    });

    it("a printed card made wrong by a rebuild after the job moved on is voided and flagged to shred", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await service.markCardDone(card.print_id);
      await moveTo(jobId, "printed");
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      await sweepCards(service, new Date());
      expect((await cardsOf(jobId))[0].status).toBe("void");
      expect(await flagsOf(jobId)).toMatchObject({ card_shred: true });
    });

    it("claims a card even when the job's updated_at carries microseconds", async () => {
      const jobId = await readyJob();
      await sql(`update lab_job set updated_at = '2026-12-10 01:02:03.123456+00' where id = $1`, [jobId]);
      expect(mine(await poll(), jobId)).toHaveLength(1);
    });

    it("says Card not printed for a job back at ready after Pack whose old card was shredded and no new one can print", async () => {
      const jobId = await readyJob();
      const [first] = mine(await poll(), jobId);
      await service.markCardDone(first.print_id);
      await moveTo(jobId, "qc_passed");
      await apply(jobId, "PACKED");
      await moveTo(jobId, "ready");
      // Same packet; nothing can be queued (no frame to trace), and time passes.
      await sql(`update lab_job set stage_since = now() - interval '6 minutes', frame_product_id = null where id = $1`, [jobId]);
      await sql(`update lab_print set created_at = now() - interval '20 minutes' where lab_job_id = $1`, [jobId]);
      await sweepCards(service, new Date());
      expect(await flagsOf(jobId)).toMatchObject({ card_not_printed: true });
    });

    it("refuses Mark printed until a card has printed for the packet as it is now", async () => {
      const jobId = await readyJob();
      const refused = () => expect(apply(jobId, "PRINTED")).rejects.toMatchObject({ code: "not_allowed", message: expect.stringMatching(/no card has printed/) });
      const printed = async () => service.hasPrintedCard(jobId, ((await service.retrieveLabJob(jobId)) as any).packet_snapshot); // eslint-disable-line @typescript-eslint/no-explicit-any
      await refused(); // no card at all
      await ensureCards(container());
      await refused(); // waiting
      const [card] = mine(await poll(), jobId);
      await refused(); // sent, not confirmed
      await service.markCardFailed(card.print_id, "paper_out");
      await refused(); // did not print
      const [again] = mine(await poll(), jobId);
      await service.markCardDone(again.print_id);
      expect(await printed()).toBe(true);
      // The packet changed under it, before any sweep voided the card.
      await sql(`update lab_job set packet_snapshot = jsonb_set(packet_snapshot, '{prescription,pd_left}', '30') where id = $1`, [jobId]);
      expect(await printed()).toBe(false);
      await refused();
      expect((await stageOf(jobId)).stage).toBe("ready");
      // Its replacement prints: accepted.
      const [next] = mine(await poll(), jobId);
      await service.markCardDone(next.print_id);
      await apply(jobId, "PRINTED");
      expect((await stageOf(jobId)).stage).toBe("printed");
    });

    it("a reprint pressed over a card nobody confirmed does not open Mark printed; the reprint's own done does", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      // The first send is never reported; the second is reported failed.
      await sql(`update lab_print set fetched_at = now() - interval '3 minutes' where id = $1`, [card.print_id]);
      expect(mine(await poll(), jobId)).toHaveLength(1);
      await service.markCardFailed(card.print_id, "offline");
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      // Closed as printed (it may be in the tray), but not confirmed.
      expect((await cardsOf(jobId))[0].status).toBe("done");
      await expect(apply(jobId, "PRINTED")).rejects.toMatchObject({ code: "not_allowed" });
      const [again] = mine(await poll(), jobId);
      await service.markCardDone(again.print_id);
      await apply(jobId, "PRINTED");
      expect((await stageOf(jobId)).stage).toBe("printed");
    });

    it("refuses Mark printed on a card Pack shredded", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await service.markCardDone(card.print_id);
      await moveTo(jobId, "qc_passed");
      await apply(jobId, "PACKED");
      await moveTo(jobId, "ready");
      await expect(apply(jobId, "PRINTED")).rejects.toMatchObject({ code: "not_allowed" });
    });

    it("lets a job no card prints for by itself start from a reprint", async () => {
      const jobId = await readyJob("prod_plain");
      expect(mine(await poll(), jobId)).toHaveLength(0);
      await queueCardFor(container(), jobId, "reprint", "lost", "u");
      const [card] = mine(await poll(), jobId);
      await service.markCardDone(card.print_id);
      await apply(jobId, "PRINTED");
      expect((await stageOf(jobId)).stage).toBe("printed");
    });

    const rxChanged = (jobId: string) =>
      service.applyProductionAction({ job_id: jobId, action: "RX_CHANGED", idempotency_key: `rx:${jobId}:${++n}`, actor: { type: "system", id: "t" } });

    it("asks for the old card the moment a prescription changes, while the packet is still rebuilding", async () => {
      const jobId = await readyJob();
      const [card] = mine(await poll(), jobId);
      await service.markCardDone(card.print_id);
      await apply(jobId, "PRINTED");
      await rxChanged(jobId);
      // No sweep has run; the packet is the old one.
      expect((await sql<{ status: string }>(`select status from lab_job where id = $1`, [jobId]))[0].status).toBe("pending_rx");
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: true });
      expect(mine(await poll(), jobId)).toHaveLength(0);
      await apply(jobId, "CARD_DESTROYED");
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      // The rebuild gives the same packet: the shredded card is not its card.
      await sql(`update lab_job set status = 'queued' where id = $1`, [jobId]);
      await expect(apply(jobId, "PRINTED")).rejects.toMatchObject({ code: "not_allowed" });
      const sent = mine(await poll(), jobId);
      expect(sent.map((c) => c.card.kind)).toEqual(["replacement"]);
    });

    it("a prescription changed before any card was sent asks for nothing to be pulled, and prints a first card", async () => {
      const jobId = await readyJob();
      await ensureCards(container());
      await rxChanged(jobId);
      expect(await flagsOf(jobId)).toMatchObject({ card_replace: false, card_shred: false });
      await sql(`update lab_job set status = 'queued' where id = $1`, [jobId]);
      expect(mine(await poll(), jobId).map((c) => [c.card.kind, c.card.replaces_earlier])).toEqual([["auto", false]]);
    });

    it("tells the board when the agent last asked for work", async () => {
      await poll();
      const last = await service.printAgentLastPoll();
      expect(last).toBeInstanceOf(Date);
      expect(Date.now() - last!.getTime()).toBeLessThan(60_000);
    });
  });
}
