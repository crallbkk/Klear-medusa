import { Badge, Button, Container, Heading, Text } from "@medusajs/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BigAlert } from "../../../components/big-alert";
import { StationJob } from "../../../components/station-job";
import { STATIONS, type Station } from "../../../../modules/lms/stations";
import { sdk } from "../../../lib/client";
import { cardBadge, failureMessage, printerOfflineText, waited, type QueueJob } from "../../../lib/lab";
import { signalRefused } from "../../../lib/refusal";
import { STATION_LABEL, jobRef, rememberStation, rememberedStation, stageAtStation, type Scan } from "../../../lib/station";
import { useScanner } from "../../../lib/use-scanner";

type StationResponse = {
  station: Station;
  /** No order and nothing of the packet: see the route. */
  jobs: QueueJob[];
  waiting_for_card: number;
  needs_ops: number;
  truncated: boolean;
  printer?: { last_poll_at: string | null; offline: boolean };
};

/** One bench station: its queue, and the job scanned or tapped (spec 6). */
const StationsPage = () => {
  const [station, setStation] = useState<Station | null>(rememberedStation);
  const [params, setParams] = useSearchParams();
  const open = params.get("job");
  const show = (id: string | null) => {
    setAlert(null);
    setParams(id ? { job: id } : {});
  };
  // Shown large across the top (spec 6.4.2): the eyes are on the lens.
  const [alert, setAlert] = useState<{ title: string; text: string } | null>(null);
  const refuse = (title: string, text: string) => {
    signalRefused();
    setAlert({ title, text });
  };

  const queue = useQuery({
    queryKey: ["lab-station", station],
    enabled: station !== null,
    queryFn: () => sdk.client.fetch<StationResponse>(`/admin/lab-stations/${station}`),
    staleTime: 0,
    refetchInterval: 15_000,
  });

  /** A scan no open job took: a job card opens its job, anything else is refused. */
  const onScan = (scan: Scan) => {
    if (!station) return refuse("NO STATION", "Choose this bench's station first.");
    if (scan.kind === "job") return show(scan.id);
    if (scan.kind === "unknown") return refuse("UNKNOWN BARCODE", "That is not a job card or a lens.");
    refuse(
      station === "pick" ? "NO JOB OPEN" : "LENS NOT NEEDED HERE",
      station === "pick" ? "No job open. Scan the job card first." : "Lenses are scanned at Pick only.",
    );
  };
  // An open job listens for itself (it takes the lens scans).
  const jobListens = station !== null && open !== null;
  useScanner((scan) => {
    if (!jobListens) onScan(scan);
  });

  const choose = (s: Station) => {
    rememberStation(s);
    setStation(s);
    show(null);
  };

  return (
    <div className="flex flex-col gap-3">
      <Container className="divide-y p-0">
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <Heading>{station ? `Station: ${STATION_LABEL[station]}` : "Which station is this?"}</Heading>
          <div className="flex items-center gap-2">
            <Button asChild variant="secondary" size="large" className="min-h-12">
              <Link to="/lab">Board</Link>
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 px-6 py-4" role="group" aria-label="Station">
          {STATIONS.map((s) => (
            <Button
              key={s}
              size="xlarge"
              className="min-h-12 min-w-24"
              variant={s === station ? "primary" : "secondary"}
              aria-pressed={s === station}
              onClick={() => choose(s)}
            >
              {STATION_LABEL[s]}
            </Button>
          ))}
        </div>
        {printerOfflineText(queue.data?.printer) ? (
          <div className="px-6 py-4">
            <Text weight="plus" className="text-ui-fg-error">
              {printerOfflineText(queue.data?.printer)}
            </Text>
          </div>
        ) : null}
      </Container>

      {alert && !open ? <BigAlert {...alert} /> : null}

      {station && open ? (
        // Another job, or another station, starts from nothing: no tick and
        // no packet of one job is ever drawn under another.
        <StationJob key={`${station}:${open}`} id={open} station={station} onScan={onScan} onClose={() => show(null)} />
      ) : null}

      {station && !open ? (
        <Container className="divide-y p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4">
            <Text size="large">Scan a job card, or tap a job.</Text>
            <div className="flex flex-wrap gap-2">
              {(queue.data?.waiting_for_card ?? 0) > 0 ? (
                <Badge color="orange">
                  {queue.data?.waiting_for_card} waiting for a card to print
                </Badge>
              ) : null}
              <Badge color={(queue.data?.needs_ops ?? 0) > 0 ? "red" : "grey"}>
                {queue.data?.needs_ops ?? 0} {queue.data?.needs_ops === 1 ? "job needs" : "jobs need"} ops
              </Badge>
            </div>
          </div>
          {queue.isError ? (
            <div className="px-6 py-4">
              <Text className="text-ui-fg-error">
                The queue could not be refreshed and may be out of date: {failureMessage(queue.error)}
              </Text>
            </div>
          ) : null}
          {queue.isLoading ? (
            <div className="px-6 py-4">
              <Text className="text-ui-fg-subtle">Loading…</Text>
            </div>
          ) : null}
          {queue.data && queue.data.jobs.length === 0 ? (
            <div className="px-6 py-4">
              <Text className="text-ui-fg-subtle">Nothing to do at this station.</Text>
            </div>
          ) : null}
          {(queue.data?.jobs ?? []).map((job) => (
            <button
              key={job.id}
              type="button"
              onClick={() => show(job.id)}
              className="hover:bg-ui-bg-base-hover focus-visible:shadow-borders-interactive-with-focus flex min-h-16 w-full items-center justify-between gap-3 px-6 py-3 text-left outline-none"
            >
              <span className="flex flex-col">
                <span className="font-mono text-xl font-semibold">{jobRef(job.id)}</span>
                <span className="txt-medium text-ui-fg-subtle">
                  {stageAtStation(job.stage)}
                  {job.created_at ? ` · ordered ${waited(job.created_at)} ago` : ""}
                </span>
              </span>
              <span className="flex shrink-0 gap-2">
                {cardBadge(job) ? <Badge color="red">{cardBadge(job)}</Badge> : null}
                {job.overdue ? <Badge color="red">Overdue</Badge> : null}
                {job.remake_count > 0 ? <Badge color="orange">Remake {job.remake_count}</Badge> : null}
              </span>
            </button>
          ))}
          {queue.data?.truncated ? (
            <div className="px-6 py-4">
              <Text className="text-ui-fg-error">There are more jobs than this list shows.</Text>
            </div>
          ) : null}
        </Container>
      ) : null}
    </div>
  );
};

export default StationsPage;
