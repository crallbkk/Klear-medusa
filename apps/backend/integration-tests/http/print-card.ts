import { packetHash } from "../../src/modules/lms/card";

/** The job's card goes through the real queue and is confirmed printed:
 *  PRINTED is refused without one. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function printCard(lms: any, jobId: string): Promise<void> {
  const job = await lms.retrieveLabJob(jobId);
  const card = await lms.queueCard(jobId, "auto", packetHash(job.packet_snapshot));
  // The hand-off may touch the job row between the read and the claim.
  for (let i = 0; i < 20; i++) {
    const { updated_at } = await lms.retrieveLabJob(jobId);
    if (await lms.markCardFetched(card, updated_at)) {
      await lms.markCardDone(card);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the test card could not be claimed");
}
