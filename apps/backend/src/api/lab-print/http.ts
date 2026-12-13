import type { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { authorizeBearer } from "../ops-feed/auth";
import { answerFeedFailure } from "../ops-feed/feed-http";

/**
 * The print agent's routes (LMS spec PHASE-1-SPEC.md 4.3). Its own bearer
 * secret, `LMS_PRINT_AGENT_SECRET`: unset or short answers 503, and no
 * other secret opens these routes (`../ops-feed/auth.ts`). Not under
 * `/admin`, so no admin session, customer token or API key is accepted.
 */
export function authorizePrintAgent(req: MedusaRequest, res: MedusaResponse): boolean {
  return authorizeBearer(req, res, "LMS_PRINT_AGENT_SECRET", { error: "print agent not configured" });
}

/** A failure: logged and reported by its kind only (a database error's
 *  text can hold a prescription), with a fixed sentence to the agent. */
export function answerPrintFailure(res: MedusaResponse, where: string, err: unknown): void {
  answerFeedFailure(res, where, err);
}
