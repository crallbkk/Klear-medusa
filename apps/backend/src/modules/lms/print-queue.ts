// The print queue's rules (spec PHASE-1-SPEC.md 3.1, 4.4, 4.5, 4.6): which
// card is stale, which job can have a card, which cards go out now. The
// SQL is in the module service; the frame's trace slot comes through
// Query. Used by `GET /lab-print/pending` and the reprint route.

import type { MedusaContainer } from "@medusajs/framework/types";
import { LMS_MODULE, type OpenCardRow } from "./service";
import type LmsModuleService from "./service";
import { packetProblem } from "./board";
import { lensNotStocked } from "./readiness";
import { framesOf } from "./readiness-read";
import {
  AGENT_OFFLINE_AFTER_MS,
  buildCard,
  CARDS_PER_POLL,
  MAX_CARD_SENDS,
  MAX_PRINT_ATTEMPTS,
  packetHash,
  REOFFER_AFTER_MS,
  REPRINT_STAGES,
  type Card,
  type PrintKind,
} from "./card";
import { ProductionError } from "./production";

const PRINT_AGENT = { type: "system" as const, id: "print-agent" };

/**
 * "The card printer has been offline since 03:12" (spec 4.7.2): when the
 * print agent last asked for work, and whether that is too long ago. The
 * agent stops asking while its printer is down, so this covers both. A
 * failed read says offline.
 */
export async function printerState(
  lms: Pick<LmsModuleService, "printAgentLastPoll">,
  now: Date,
): Promise<{ last_poll_at: string | null; offline: boolean }> {
  const lastPoll = await lms.printAgentLastPoll().catch(() => null);
  return {
    last_poll_at: lastPoll ? lastPoll.toISOString() : null,
    offline: lastPoll === null || now.getTime() - lastPoll.getTime() > AGENT_OFFLINE_AFTER_MS,
  };
}

/**
 * Why a card must not be sent, ever again (spec 4.5.1, 4.5.3), or null.
 * A packet that is only failing to hand off, or waiting for a changed
 * prescription, does not make a card stale: it is held back (`heldBack`),
 * so a Retry of the same packet finds its card still good. It goes stale
 * once the stored packet differs, or the prescription is blanked.
 */
export function staleReason(card: OpenCardRow): string | null {
  if (card.stage === "cancelled") return "job cancelled";
  if (card.rx_redacted_at) return "prescription blanked";
  if (packetHash(card.packet_snapshot) !== card.packet_hash) return "packet changed";
  // A printed card in the tray of a job at `ready`: only a changed packet
  // makes it wrong.
  if (card.status === "done") return null;
  // An auto or replacement card is for a job at `ready`; one that left it
  // with no card (moved on by hand) must not print. Warranty remakes and
  // reprints are printed up to QC; after Pack a card is never printed.
  if ((card.kind === "auto" || card.kind === "replacement") && card.stage !== "ready") return "job left ready";
  if (!REPRINT_STAGES.has(card.stage ?? "")) return "job left production";
  return null;
}

/**
 * A stale card that went out for a job a person moved on from `ready`
 * (its `done` was lost): it is the card in the tray, so it is closed as
 * printed, not voided (voiding would ask for it to be shredded).
 */
export function settles(card: Pick<OpenCardRow, "status" | "on_paper">, reason: string | null): boolean {
  // Failed with on_paper: an earlier send may have printed (its done lost).
  return reason === "job left ready" && (card.status === "fetched" || card.status === "failed") && card.on_paper;
}

/** Held back, not voided: prints after release (spec 4.5.2), or once the
 *  packet hands off again or its changed prescription lands. */
export function heldBack(card: Pick<OpenCardRow, "on_hold" | "cut_question_pending" | "job_status" | "rx_redacted_at">): boolean {
  return (
    card.on_hold ||
    card.cut_question_pending ||
    packetProblem({ status: card.job_status, rx_redacted_at: card.rx_redacted_at }) !== null
  );
}

/** Due to go out on this poll (spec 4.5.5, 4.7). */
export function dueNow(card: Pick<OpenCardRow, "status" | "fetched_at" | "attempts" | "sends">, now: Date): boolean {
  if (card.sends >= MAX_CARD_SENDS) return false;
  if (card.status === "waiting") return true;
  if (card.status === "fetched") {
    return card.fetched_at !== null && now.getTime() - new Date(card.fetched_at).getTime() >= REOFFER_AFTER_MS;
  }
  if (card.status === "failed") return card.attempts < MAX_PRINT_ATTEMPTS;
  return false;
}

/**
 * Queue a first or replacement card for every job at `ready` that can have
 * one and has none for its current packet (spec 3.1.2), and a card for
 * every warranty remake that has none (3.1.6.2). Lots are not checked: the
 * lot list does not exist yet (6.7.5.1.1).
 *
 * "Has one" is any card of any kind for this packet that is not void: a
 * reprint that printed is the job's card, and a voided card is never the
 * one to work from (it was shredded, or is to be). "Replacement"
 * only when an earlier card may be on paper: a card that never left the
 * server or never printed is not replaced, so nobody hunts for it.
 */
export async function ensureCards(container: MedusaContainer): Promise<number> {
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  let queued = 0;

  const candidates = await lms.cardCandidates();
  const needing = candidates.filter((c) => {
    if (!c.packet_snapshot) return false;
    const hash = packetHash(c.packet_snapshot);
    // A card on its way (a reprint at ready) is the job's card.
    if (c.cards.some((card) => card.status === "waiting" || card.status === "fetched")) return false;
    // A card printed before the job was last packed was shredded at Pack.
    return !c.cards.some((card) => card.packet_hash === hash && card.status !== "void" && !card.packed_out);
  });
  if (needing.length > 0) {
    const frames = await framesOf(container, needing.map((c) => c.frame_product_id ?? "").filter(Boolean));
    for (const c of needing) {
      // Both lenses stocked and the frame traced (3.1.1); otherwise the
      // readiness hold deals with it, and no card prints.
      if (lensNotStocked(c.packet_snapshot)) continue;
      if (!c.frame_product_id || frames.get(c.frame_product_id)?.slot == null) continue;
      const hadCard = c.cards.some((card) => card.on_paper && !card.packed_out);
      // One job's failure never stops the cards of the others (4.5.4).
      try {
        const id = await lms.queueCard(c.id, hadCard ? "replacement" : "auto", packetHash(c.packet_snapshot));
        if (id) queued++;
      } catch (e) {
        console.error(`[lab-print] card not queued for job ${c.id}: ${e instanceof Error ? e.name : "unknown"}`);
      }
    }
  }

  // Warranty remakes, whichever route started them. The lens and frame are
  // not checked: the job is already in production, and the card is how the
  // bench works it.
  for (const w of await lms.warrantyCandidates()) {
    if (!w.packet_snapshot) continue;
    try {
      const id = await lms.queueCard(w.id, "warranty_remake", packetHash(w.packet_snapshot));
      if (id) queued++;
    } catch (e) {
      console.error(`[lab-print] warranty card not queued for job ${w.id}: ${e instanceof Error ? e.name : "unknown"}`);
    }
  }
  return queued;
}

/**
 * Close the cards that must never print: settle the ones in the tray of a
 * job moved on by hand, void the rest. Run on every poll and every minute
 * by the readiness job, so the board learns of a card to shred or replace
 * while the printer is down and the agent is not polling.
 */
export async function sweepCards(lms: LmsModuleService, now: Date): Promise<void> {
  const open = await lms.openCards();
  const stale = open
    .map((c) => ({ c, reason: staleReason(c) }))
    .filter((s) => s.reason !== null);
  await lms.settleCards(stale.filter((s) => settles(s.c, s.reason)).map((s) => s.c.id), now);
  await lms.voidCards(stale.filter((s) => !settles(s.c, s.reason)).map((s) => s.c.id), now);
  await lms.expireCards(
    open.filter((c) => staleReason(c) === null && expired(c, now)).map((c) => c.id),
    now,
  );
}

/** Sent the most times allowed and never reported on: it waits for a person. */
export function expired(card: Pick<OpenCardRow, "status" | "sends" | "fetched_at">, now: Date): boolean {
  return (
    card.status === "fetched" &&
    card.sends >= MAX_CARD_SENDS &&
    card.fetched_at !== null &&
    now.getTime() - new Date(card.fetched_at).getTime() >= REOFFER_AFTER_MS
  );
}

/**
 * One poll of the print agent (spec 4.5.4): record the poll, void stale
 * cards, queue new ones, then send up to 20, each recorded as
 * PACKET_PRINTED by the print agent BEFORE its content leaves (4.6).
 */
export async function pendingCards(
  container: MedusaContainer,
  now: Date,
): Promise<Array<{ print_id: string; card: Card }>> {
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  await lms.recordPrintAgentPoll(now);
  await sweepCards(lms, now);
  // Queueing new cards failing never stops the cards already queued.
  try {
    await ensureCards(container);
  } catch (e) {
    console.error(`[lab-print] cards not queued this poll: ${e instanceof Error ? e.name : "unknown"}`);
  }

  const ready = (await lms.openCards())
    .filter((c) => staleReason(c) === null && !heldBack(c) && dueNow(c, now))
    .slice(0, CARDS_PER_POLL);
  if (ready.length === 0) return [];

  const frames = await framesOf(container, ready.map((c) => c.frame_product_id ?? "").filter(Boolean));
  const out: Array<{ print_id: string; card: Card }> = [];
  for (const c of ready) {
    const frame = c.frame_product_id ? frames.get(c.frame_product_id) : undefined;
    // Built before the claim: a card that cannot be built is never claimed
    // or recorded, and never stops the batch.
    let card: Card;
    try {
      card = buildCard({
        jobId: c.lab_job_id,
        kind: c.kind as PrintKind,
        packet: c.packet_snapshot ?? {},
        traceSlot: frame?.slot ?? null,
        frameName: frame?.name ?? null,
        now,
      });
    } catch (err) {
      console.error(`[lab-print] card ${c.id} for job ${c.lab_job_id} not built: ${err instanceof Error ? err.name : "unknown"}`);
      continue;
    }
    // Claim first: a second poll at the same moment gets nothing for it.
    // One card's failure never stops the batch (spec 4.5.4).
    let claimed = false;
    try {
      claimed = await lms.markCardFetched(c.id, c.job_updated_at, now);
      if (!claimed) continue;
      // The same key on a re-offer: the print is recorded once (4.6).
      await lms.applyProductionAction({
        job_id: c.lab_job_id,
        action: "PACKET_PRINTED",
        idempotency_key: `print:${c.id}`,
        actor: PRINT_AGENT,
      });
    } catch (err) {
      // Not recorded, so not sent. Logged by id and kind only.
      const kind = err instanceof ProductionError ? err.code : err instanceof Error ? err.name : "unknown";
      console.error(`[lab-print] card ${c.id} for job ${c.lab_job_id} not sent: ${kind}`);
      // Claimed but not sent: not on paper; offered again after the wait.
      if (claimed) {
        await lms.unclaimCard(c.id).catch((e) => {
          // Left counted as sent: the board may ask for a card never sent.
          console.error(`[lab-print] card ${c.id} not released: ${e instanceof Error ? e.name : "unknown"}`);
        });
      }
      continue;
    }
    out.push({ print_id: c.id, card });
  }
  return out;
}

/**
 * Queue a reprint (spec 3.1.6.3, 4.8), with who asked for it. Bound to the
 * job's current packet. Returns the card id, or null when a reprint is
 * already waiting. Warranty remake cards are queued by the poll
 * (`ensureCards`), whatever route started the remake.
 */
export async function queueCardFor(
  container: MedusaContainer,
  jobId: string,
  kind: Extract<PrintKind, "reprint">,
  reason: string | null,
  requestedBy: string | null,
): Promise<string | null> {
  const lms = container.resolve(LMS_MODULE) as LmsModuleService;
  const [job] = (await lms.listLabJobs({ id: jobId }, { select: ["id", "packet_snapshot"], take: 1 })) as unknown as Array<{
    id: string;
    packet_snapshot: Record<string, unknown> | null;
  }>;
  if (!job) throw new ProductionError("not_found", "no such lab job");
  return lms.queueCard(jobId, kind, packetHash(job.packet_snapshot), reason, requestedBy);
}
