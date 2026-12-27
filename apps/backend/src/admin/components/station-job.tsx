import { Badge, Button, Container, Drawer, Heading, Input, Text, toast } from "@medusajs/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { DONE_ACTION, STATIONS, stationOf, type Station } from "../../modules/lms/stations";
import { sdk } from "../lib/client";
import {
  actionLabel,
  buildDetail,
  failureMessage,
  fieldsFor,
  keyFor,
  newKey,
  packetIsCurrent,
  requestIdentity,
  stageLabel,
  type JobResponse,
  type LabJob,
  type Packet,
} from "../lib/lab";
import { signalAccepted, signalRefused } from "../lib/refusal";
import {
  StartedOnly,
  EYE_OF,
  EYE_WORD,
  STATION_LABEL,
  classifyScan,
  eyeForLens,
  eyesNeeded,
  failureTitle,
  hasMeterPanel,
  jobRef,
  lastIssuedEyes,
  lensProblem,
  meterNumber,
  recordPick,
  stageAtStation,
  type EyeLetter,
  type Scan,
  type Ticks,
} from "../lib/station";
import { useScanner } from "../lib/use-scanner";
import { BigAlert } from "./big-alert";
import { FieldInput } from "./field-input";
import { BlockerDrawing, EdgerPanel, LensmeterPanel } from "./machine-screens";

const EYES: EyeLetter[] = ["R", "L"];
/** Steps behind "Problem" (spec 6.3.4), when the job offers them. */
const PROBLEMS = ["LENS_SPOILED", "FRAME_DAMAGED", "HOLD", "NOTE"];

type At = Pick<LabJob, "stage_version" | "event_seq">;
type Form = At & { action: string; values: Record<string, string>; problem?: string };
type Alert = { title: string; text: string };

/** The packet stays off paper: the browser's own print would leave one with
 *  only a "viewed" on record. */
const NOT_ON_PAPER = `@media print { .lab-packet { display: none !important; } }`;

/**
 * One job at one station (spec 6.3): what this station needs of the packet,
 * large, and one button that records the step. The screen holds no rules:
 * what can be done comes from the job route, and the writer checks it all
 * again.
 */
export const StationJob = ({
  id,
  station,
  onScan,
  onClose,
}: {
  id: string;
  station: Station;
  /** A scan that is not a lens for this job. */
  onScan: (scan: Scan) => void;
  onClose: () => void;
}) => {
  const queryClient = useQueryClient();
  const { data, error, isError, dataUpdatedAt, refetch } = useQuery({
    queryKey: ["lab-job", id],
    queryFn: () => sdk.client.fetch<JobResponse>(`/admin/lab-jobs/${id}/production`),
    // The admin keeps answers fresh for 90 seconds; a job moves faster.
    staleTime: 0,
    // A job that never opened is not asked for again by itself: each try
    // would sound the alarm anew.
    refetchInterval: (q) => (q.state.data ? 15_000 : false),
    refetchOnWindowFocus: "always",
    // A card that opens nothing should say so at once.
    retry: false,
  });
  const kept = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [problems, setProblems] = useState(false);
  const [alert, setAlert] = useState<Alert | null>(null);
  // Ticks belong to the round of picking they were scanned in: once the job
  // has moved on, a lens needed again must be scanned again.
  const [scanned, setScanned] = useState<{ version: number; ticks: Ticks }>({ version: -1, ticks: {} });
  // Is this screen still the one shown? A step can be answered after.
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const refuse = (title: string, text: string) => {
    signalRefused();
    if (alive.current) setAlert({ title, text });
    else toast.error(`${jobRef(id)}: ${text}`);
  };
  const close = () => {
    if (alive.current) onClose();
  };

  const reload = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["lab-job", id] }),
      queryClient.invalidateQueries({ queryKey: ["lab-station"] }),
      queryClient.invalidateQueries({ queryKey: ["lab-queue"] }),
    ]);

  // Nothing to open: the sound and the flash, once.
  const missing = isError && !data;
  useEffect(() => {
    if (missing) signalRefused();
  }, [missing]);

  const job = data?.job;
  const actions = data?.actions;
  const version = job?.stage_version ?? -1;
  const ticks = scanned.version === version ? scanned.ticks : {};
  const setTicks = (next: Ticks) => setScanned({ version, ticks: next });
  const at = stationOf(job?.stage);
  const here = at === station;
  const stopped = !!job && (job.on_hold || job.cut_question_pending);
  // What Done records here, if the job offers it. Pick starts a job at
  // `ready` (PRINTED) and issues its lenses.
  const doneStep = station === "pick" ? (job?.stage === "ready" ? "PRINTED" : "LENS_ISSUED") : DONE_ACTION[station];
  const failedQc = here && job?.stage === "qc_failed";
  const workable = here && !stopped && !!actions && (failedQc || actions.lab.includes(doneStep));

  // ── The packet: a recorded look, made when the job can be worked here ──
  // Held in this screen's memory only, and dropped when it stops being the
  // one to work from. Pack needs nothing of it, so no look is made there.
  const needsPacket = station !== "pack";
  const [shown, setShown] = useState<{ packet: Packet; asOf: string; lookedAt: number } | null>(null);
  const [looking, setLooking] = useState(false);
  const [lookFailed, setLookFailed] = useState<string | null>(null);
  const lookAllowed = actions?.packet ?? false;
  const stale =
    shown !== null &&
    job !== undefined &&
    (dataUpdatedAt > shown.lookedAt ? !packetIsCurrent(shown.asOf, job, lookAllowed) : !lookAllowed);
  const packet = shown && !stale && workable ? shown.packet : null;
  const look = async () => {
    setLooking(true);
    setLookFailed(null);
    try {
      // Every look is its own record, so every look has its own key.
      const seen = await sdk.client.fetch<{ packet: Packet; as_of: string }>(`/admin/lab-jobs/${id}/packet`, {
        method: "POST",
        body: { idempotency_key: newKey(), printed: false },
      });
      setShown({ packet: seen.packet, asOf: seen.as_of, lookedAt: Date.now() });
    } catch (err) {
      setLookFailed(failureMessage(err));
    } finally {
      setLooking(false);
      void reload();
    }
  };
  useEffect(() => {
    if (!stale) return;
    setShown(null);
    // Ticks were for the old prescription's lenses.
    setScanned({ version: -1, ticks: {} });
    refuse("THE PACKET CHANGED", "Check the numbers again before going on.");
  }, [stale]);
  // One look per opening, and one more when a changed packet was dropped.
  const mustLook = needsPacket && workable && lookAllowed && shown === null && !looking && lookFailed === null;
  const asked = useRef(false);
  useEffect(() => {
    if (!mustLook) {
      asked.current = false;
      return;
    }
    if (asked.current) return;
    asked.current = true;
    void look();
  }, [mustLook]);

  // ── The lens scan (spec 6.5.3) ─────────────────────────────────────────
  const needed = job ? eyesNeeded(job) : EYES;
  const allTicked = needed.every((e) => ticks[e]);
  const takeLens = (sku: string) => {
    if (station !== "pick") return refuse("LENS NOT NEEDED HERE", "Lenses are scanned at Pick only.");
    if (!packet) {
      return refuse("LENS NOT TAKEN", "This job cannot be picked right now. Read the message on the job.");
    }
    const eye = eyeForLens(packet, needed, ticks, sku);
    // The scanner read the same label twice: the lens in hand is the right one.
    if (!eye && Object.values(ticks).includes(sku)) {
      return refuse("ALREADY SCANNED", `${sku} is ticked already. If you are holding a second one, put that one back.`);
    }
    if (!eye) return refuse("WRONG LENS", `${sku}. This is the wrong lens. Put it back on its shelf.`);
    setAlert(null);
    setTicks({ ...ticks, [eye]: sku });
    signalAccepted();
  };
  const takeScan = (scan: Scan) => {
    if (form || problems) return refuse("FORM OPEN", "Close the open form first, then scan.");
    if (busy) return refuse("WAIT", "The last step is still being recorded.");
    if (scan.kind === "lens") return takeLens(scan.sku);
    if (scan.kind === "unknown") return refuse("UNKNOWN BARCODE", "That is not a job card or a lens.");
    setAlert(null);
    onScan(scan);
  };
  useScanner(takeScan);

  // ── Recording a step ───────────────────────────────────────────────────
  const post = (action: string, on: At, values: Record<string, string>, detail?: Record<string, unknown>) =>
    sdk.client.fetch<{ job: At; replayed?: boolean }>(
      `/admin/lab-jobs/${id}/${actions?.ops.includes(action) ? "ops-actions" : "actions"}`,
      {
        method: "POST",
        body: {
          action,
          // The same press again, or a retry with no answer, is the same request.
          idempotency_key: keyFor(kept.current, requestIdentity(action, { id, ...on }, values)),
          expected_version: on.stage_version,
          detail,
        },
      },
    );
  /** Run a step; on a refusal say why, large, and show the job as it is now. */
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setAlert(null);
    try {
      await work();
      signalAccepted();
      await reload();
    } catch (err) {
      const why = err instanceof StartedOnly ? err.why : err;
      refuse(failureTitle(err), failureMessage(why));
      if ((why as { status?: number })?.status === 409) setForm(null);
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const done = () =>
    run(async () => {
      if (!job) return;
      const on: At = { stage_version: job.stage_version, event_seq: job.event_seq };
      if (station === "pick") {
        // Two steps, each with its own key. If the second is refused the job
        // is started and still in this queue.
        await recordPick(
          post,
          job.stage,
          on,
          needed.map((eye) => ({ eye, sku: ticks[eye] as string })),
        );
      } else {
        await post(doneStep, on, {});
      }
      const next = STATIONS[STATIONS.indexOf(station) + 1];
      toast.success(`${jobRef(id)}: done${next ? `, take it to ${STATION_LABEL[next].toUpperCase()}` : ""}`);
      close();
    });

  const openForm = (action: string) => {
    if (!job) return;
    setAlert(null);
    setProblems(false);
    setForm({ action, values: {}, stage_version: job.stage_version, event_seq: job.event_seq });
  };
  const submitForm = () => {
    if (!form) return;
    const built = buildDetail(form.action, form.values);
    if (!built.ok) return setForm({ ...form, problem: built.message });
    void run(async () => {
      await post(form.action, form, form.values, built.detail);
      setForm(null);
      toast.success(`${actionLabel(form.action)}: recorded`);
    });
  };

  if (!data || !job || !actions) {
    return (
      <Container className="flex flex-col gap-4">
        {alert ? <BigAlert {...alert} /> : null}
        <Text size="large" className={missing ? "text-ui-fg-error" : "text-ui-fg-subtle"}>
          {missing ? `${jobRef(id)} could not be opened: ${failureMessage(error)}` : "Loading…"}
        </Text>
        {missing ? (
          <div className="flex gap-2">
            <Button size="xlarge" variant="secondary" onClick={() => refetch()}>
              Try again
            </Button>
            <Button size="xlarge" variant="secondary" onClick={onClose}>
              Back to the queue
            </Button>
          </div>
        ) : null}
      </Container>
    );
  }

  const nextStation = STATIONS[STATIONS.indexOf(station) + 1];
  const canDone = workable && !failedQc && (!needsPacket || packet !== null) && (station !== "pick" || allTicked);
  const issued = lastIssuedEyes(data.events);
  const oneEye = station === "edge" && issued?.length === 1 ? issued[0] : null;
  const offeredProblems = PROBLEMS.filter((a) => actions.lab.includes(a) || actions.ops.includes(a));

  return (
    <div className="flex flex-col gap-3">
      <style>{NOT_ON_PAPER}</style>
      {alert && !form && !problems ? <BigAlert {...alert} /> : null}
      <Container className="divide-y p-0">
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <Heading className="font-mono text-3xl">{jobRef(id)}</Heading>
            <Badge color="blue">{here ? stageAtStation(job.stage) : stageLabel(job.stage)}</Badge>
            {job.remake_count > 0 ? <Badge color="orange">Remake {job.remake_count}</Badge> : null}
          </div>
          <div className="flex gap-2">
            {offeredProblems.length > 0 ? (
              <Button size="xlarge" variant="danger" disabled={busy} onClick={() => setProblems(true)}>
                Problem
              </Button>
            ) : null}
            <Button size="xlarge" variant="secondary" disabled={busy} onClick={onClose}>
              Close
            </Button>
          </div>
        </div>

        {isError ? <Line error>This job could not be refreshed and may be out of date.</Line> : null}
        {!here ? (
          <Line error big>
            {at
              ? `This job is at ${STATION_LABEL[at].toUpperCase()}, not at ${STATION_LABEL[station].toUpperCase()}.`
              : `This job is not at a station: ${stageLabel(job.stage)}.`}
          </Line>
        ) : null}
        {job.on_hold ? (
          <Line error big>
            On hold{job.hold_reason ? `: ${job.hold_reason}` : ""}. Tell ops.
          </Line>
        ) : null}
        {job.cut_question_pending ? (
          <Line error big>
            A lens was issued on this job. Was it cut? Answer on the full job page before anything else is done.
          </Line>
        ) : null}
        {job.card_replace || job.card_shred ? (
          <Line error big>
            {job.card_replace
              ? "The prescription changed. Find the old card and shred it; work only from the new one."
              : "An old card for this job may be about. Find it and shred it."}
          </Line>
        ) : null}
        {here && !stopped && !workable ? (
          <Line error big>
            {actions.awaiting_card
              ? "No card has printed for this job's current prescription. It cannot be started yet."
              : "This job cannot be worked on right now. See the full job page."}
          </Line>
        ) : null}
        {workable && needsPacket && !lookAllowed ? (
          <Line error big>
            This job has no packet to work from right now.
          </Line>
        ) : null}
        {lookFailed ? (
          <div className="flex flex-wrap items-center gap-3 px-6 py-4">
            <Text size="large" className="text-ui-fg-error">
              The prescription could not be shown: {lookFailed}
            </Text>
            <Button size="xlarge" variant="secondary" onClick={() => void look()}>
              Try again
            </Button>
          </div>
        ) : null}
        {looking ? <Line>Loading the prescription…</Line> : null}

        {packet ? (
          <div className="lab-packet flex flex-col gap-6 px-6 py-6">
            {station === "pick" ? (
              <PickView
                packet={packet}
                needed={needed}
                ticks={ticks}
                onTyped={(text) => takeScan(classifyScan(text))}
                onUntick={(eye) => {
                  setAlert(null);
                  setTicks({ ...ticks, [eye]: undefined });
                }}
              />
            ) : station === "edge" ? (
              <EdgeView packet={packet} only={oneEye} />
            ) : station === "mount" ? (
              <Big label="Frame">{packet.frame_sku}</Big>
            ) : (
              <QcView packet={packet} />
            )}
          </div>
        ) : null}
        {station === "pack" && workable ? (
          <div className="px-6 py-6">
            <Big label="After packing">Shred the card.</Big>
          </div>
        ) : null}

        <div className="bg-ui-bg-base sticky bottom-0 flex flex-wrap items-center gap-3 rounded-b-lg px-6 py-4">
          {here && !stopped && !failedQc ? (
            <Button
              size="xlarge"
              className="min-h-16 px-10 text-2xl"
              disabled={!canDone || busy}
              isLoading={busy}
              onClick={() => void done()}
            >
              Done{nextStation ? ` → ${STATION_LABEL[nextStation].toUpperCase()}` : ""}
            </Button>
          ) : null}
          {station === "qc" && packet && actions.lab.includes("QC_FAILED") ? (
            <Button
              size="xlarge"
              variant="danger"
              className="min-h-16"
              disabled={busy}
              onClick={() => openForm("QC_FAILED")}
            >
              Failed QC
            </Button>
          ) : null}
          {failedQc && workable ? (
            <>
              <Text size="large" weight="plus">
                Failed QC, decide:
              </Text>
              {actions.lab.includes("REWORK") ? (
                <Button
                  size="xlarge"
                  className="min-h-16"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await post("REWORK", { stage_version: job.stage_version, event_seq: job.event_seq }, {});
                      toast.success(`${jobRef(id)}: take it back to MOUNT`);
                      close();
                    })
                  }
                >
                  Rework: same lenses → MOUNT
                </Button>
              ) : null}
              {actions.lab.includes("REMAKE_STARTED") ? (
                <Button
                  size="xlarge"
                  variant="secondary"
                  className="min-h-16"
                  disabled={busy}
                  onClick={() => openForm("REMAKE_STARTED")}
                >
                  Remake: new lens → PICK
                </Button>
              ) : null}
            </>
          ) : null}
          {station === "pick" && packet && !allTicked ? (
            <Text className="text-ui-fg-subtle">Done opens when every lens is scanned.</Text>
          ) : null}
          <Link to={`/lab/${id}`} className="txt-medium text-ui-fg-interactive ml-auto flex min-h-12 items-center">
            Full job page
          </Link>
        </div>
      </Container>

      <Drawer
        open={problems}
        onOpenChange={(open) => {
          setAlert(null);
          setProblems(open);
        }}
      >
        <Drawer.Content>
          <Drawer.Header>
            <Drawer.Title>Problem with {jobRef(id)}</Drawer.Title>
            <Drawer.Description>Choose what happened.</Drawer.Description>
          </Drawer.Header>
          <Drawer.Body className="flex flex-col gap-3">
            {alert ? <BigAlert {...alert} /> : null}
            {offeredProblems.map((action) => (
              <Button
                key={action}
                size="xlarge"
                variant="secondary"
                className="min-h-14 w-full"
                onClick={() => openForm(action)}
              >
                {actionLabel(action)}
              </Button>
            ))}
          </Drawer.Body>
        </Drawer.Content>
      </Drawer>

      <Drawer open={form !== null} onOpenChange={(open) => (open || busy ? null : setForm(null))}>
        <Drawer.Content>
          <Drawer.Header>
            <Drawer.Title>{form ? actionLabel(form.action) : ""}</Drawer.Title>
            <Drawer.Description>Recorded in the job's history against your account.</Drawer.Description>
          </Drawer.Header>
          <Drawer.Body className="flex flex-col gap-4">
            {alert ? <BigAlert {...alert} /> : null}
            {form
              ? fieldsFor(form.action).map((field) => (
                  <FieldInput
                    key={field.name}
                    field={field}
                    value={form.values[field.name] ?? ""}
                    onChange={(v) => {
                      setAlert(null);
                      setForm({ ...form, problem: undefined, values: { ...form.values, [field.name]: v } });
                    }}
                  />
                ))
              : null}
            {form?.problem ? <Text className="text-ui-fg-error">{form.problem}</Text> : null}
          </Drawer.Body>
          <Drawer.Footer>
            <Button size="xlarge" variant="secondary" disabled={busy} onClick={() => setForm(null)}>
              Cancel
            </Button>
            <Button size="xlarge" isLoading={busy} disabled={busy} onClick={submitForm}>
              Record
            </Button>
          </Drawer.Footer>
        </Drawer.Content>
      </Drawer>
    </div>
  );
};

const Line = ({ children, error, big }: { children: ReactNode; error?: boolean; big?: boolean }) => (
  <div className="px-6 py-4">
    <Text
      size="large"
      weight={big ? "plus" : "regular"}
      className={`${big ? "text-xl" : ""} ${error ? "text-ui-fg-error" : ""}`}
    >
      {children}
    </Text>
  </div>
);

const Big = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex flex-col">
    <Text className="text-ui-fg-subtle">{label}</Text>
    <span className="font-mono text-3xl font-semibold">{children}</span>
  </div>
);

/** Right always on the left, as the card has it. */
const Pair = ({ children }: { children: (eye: EyeLetter) => ReactNode }) => (
  <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
    {EYES.map((eye) => (
      <section key={eye} aria-label={`${EYE_WORD[eye]} lens`} className="flex flex-col gap-3">
        <Heading level="h2" className="text-xl">
          {eye} · {EYE_WORD[eye]}
        </Heading>
        {children(eye)}
      </section>
    ))}
  </div>
);

const PickView = ({
  packet,
  needed,
  ticks,
  onTyped,
  onUntick,
}: {
  packet: Packet;
  needed: EyeLetter[];
  ticks: Ticks;
  onTyped: (text: string) => void;
  onUntick: (eye: EyeLetter) => void;
}) => {
  const [typed, setTyped] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (typed.trim() === "") return;
    onTyped(typed);
    setTyped("");
    // Leave the box, or the next scan would land in it.
    (document.activeElement as HTMLElement | null)?.blur();
  };
  return (
    <>
      <Big label="Frame">{packet.frame_sku}</Big>
      <Pair>
        {(eye) => {
          const lens = packet.lens?.[EYE_OF[eye]];
          if (!needed.includes(eye)) return <Text size="large">Not replaced: this lens is already in the tray.</Text>;
          const plano = packet.lens_type === "non_prescription";
          if (!plano && !lens?.sku) {
            return (
              <Text size="large" weight="plus" className="text-ui-fg-error">
                {lensProblem(lens) ?? "No lens SKU"}. No lens can be scanned for this eye: tell ops.
              </Text>
            );
          }
          const ticked = ticks[eye];
          return (
            <>
              <span className="font-mono text-2xl font-semibold">{plano ? "Plano, no power" : lens?.sku}</span>
              {ticked ? (
                <div className="flex items-center gap-3">
                  <Badge color="green" size="large">
                    ✓ Scanned
                  </Badge>
                  {plano ? <span className="font-mono">{ticked}</span> : null}
                  <Button size="xlarge" variant="secondary" onClick={() => onUntick(eye)}>
                    Untick
                  </Button>
                </div>
              ) : (
                <Text size="large" className="text-ui-fg-subtle">
                  ☐ Scan this lens's shelf or box label
                </Text>
              )}
              {ticked && lens?.as_cut && hasMeterPanel(packet.lens_type) ? (
                <>
                  <LensmeterPanel eye={eye} power={lens.as_cut} at="pick" />
                  <Text>
                    Reading does not match? Untick, put the lens in the ops tray, not back on the shelf, and add a note
                    under Problem.
                  </Text>
                </>
              ) : null}
            </>
          );
        }}
      </Pair>
      <form onSubmit={submit} className="flex max-w-md items-end gap-2">
        <label className="flex flex-1 flex-col gap-2">
          <Text>Label damaged? Type the lens SKU.</Text>
          <Input
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
            className="h-12 font-mono"
          />
        </label>
        <Button type="submit" size="xlarge" variant="secondary" className="h-12">
          Check
        </Button>
      </form>
    </>
  );
};

const EdgeView = ({ packet, only }: { packet: Packet; only: EyeLetter | null }) => {
  const slot = packet.edger_trace_slot ?? null;
  const lens = (eye: EyeLetter) => packet.lens?.[EYE_OF[eye]];
  const plano = packet.lens_type === "non_prescription";
  const pd = { R: lens("R")?.edge_pd ?? null, L: lens("L")?.edge_pd ?? null };
  return (
    <>
      <div className="flex flex-wrap gap-10">
        <Big label="Edger trace slot">{slot ?? "Missing: tell ops"}</Big>
        <Big label="Frame">{packet.frame_sku}</Big>
      </div>
      {only ? (
        <Text size="large" weight="plus" className="text-ui-fg-error">
          Only the {EYE_WORD[only].toLowerCase()} lens was issued this time. The other lens is already in the tray: edge
          it only if it has not been cut.
        </Text>
      ) : null}
      <Step n={1} title="LM-700: mark each lens">
        {plano ? (
          <Text size="large">No power to match. Centre the lens and mark it.</Text>
        ) : (
          <Pair>
            {(eye) => {
              const power = lens(eye)?.as_cut;
              if (!power)
                return <Text className="text-ui-fg-error">{lensProblem(lens(eye)) ?? "No power for this eye"}</Text>;
              if (!hasMeterPanel(packet.lens_type)) return <PowerRow packet={packet} eye={eye} />;
              return (
                <>
                  <Text size="large">
                    {power.cyl === 0
                      ? "No cylinder: centre the lens, then press the marking pins."
                      : `Turn the lens until A reads ${power.axis}, then press the marking pins.`}
                  </Text>
                  <LensmeterPanel eye={eye} power={power} at="edge" />
                </>
              );
            }}
          </Pair>
        )}
        {!plano && !hasMeterPanel(packet.lens_type) ? (
          <Text size="large">Progressive: mark from the lens's own engravings.</Text>
        ) : null}
      </Step>
      <Step n={2} title="ST-1200 PLUS: block each lens">
        <Text size="large">Box mode. Put the three marking dots on the horizontal line. Mark each block R or L.</Text>
        <div className="flex flex-wrap gap-4">
          <BlockerDrawing eye="R" />
          <BlockerDrawing eye="L" />
        </div>
      </Step>
      <Step n={3} title="ALE-1200: recall the shape and cut">
        <EdgerPanel slot={slot} pd={pd} plano={plano} />
        {plano ? (
          <Text size="large">
            A plano order has no PD, and a lens with no power does not need one: leave the PD the edger shows.
          </Text>
        ) : null}
        {EYES.filter((e) => !plano && pd[e] === null).map((e) => (
          <Text key={e} size="large" className="text-ui-fg-error">
            {EYE_WORD[e]}: {lens(e)?.pd_problem ?? "PD is missing"}. Tell ops.
          </Text>
        ))}
        <Text size="large">
          {packet.lens_type === "readers" ? "This is the near PD. " : ""}Sphere, cylinder and axis are not typed into
          either machine: the marking and the blocking set the axis.
        </Text>
      </Step>
    </>
  );
};

const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => (
  <section className="border-ui-border-base flex flex-col gap-4 border-t pt-4">
    <Heading level="h2" className="text-2xl">
      {n}. {title}
    </Heading>
    {children}
  </section>
);

/** One eye's as-cut prescription, large. */
const PowerRow = ({ packet, eye }: { packet: Packet; eye: EyeLetter }) => {
  const lens = packet.lens?.[EYE_OF[eye]];
  const p = lens?.as_cut;
  if (!p) return <Text className="text-ui-fg-error">{lensProblem(lens) ?? "No power for this eye"}</Text>;
  const add = packet.prescription?.[`add_${EYE_OF[eye]}`];
  const cells: Array<[string, string]> = [
    ["SPH", meterNumber(p.sph)],
    ["CYL", meterNumber(p.cyl)],
    ["AXIS", p.axis === null ? "-" : String(p.axis)],
  ];
  // A readers lens has its ADD in the sphere already.
  if (packet.lens_type !== "readers" && typeof add === "number" && add !== 0) cells.push(["ADD", meterNumber(add)]);
  cells.push([packet.lens_type === "readers" ? "NEAR PD" : "PD", lens?.edge_pd?.toFixed(2) ?? "?"]);
  const readers = packet.lens_type === "readers";
  return (
    <>
      <Text className="text-ui-fg-subtle">
        Minus cylinder.{readers && typeof add === "number" ? ` SPH includes the ADD of ${meterNumber(add)}.` : ""}
      </Text>
      <dl className="flex flex-wrap gap-x-6 gap-y-2">
        {cells.map(([name, value]) => (
          <div key={name}>
            <dt className="txt-medium text-ui-fg-subtle">{name}</dt>
            <dd className="font-mono text-2xl font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
};

const QcView = ({ packet }: { packet: Packet }) => (
  <>
    <Big label="Frame">{packet.frame_sku}</Big>
    {packet.lens_type === "non_prescription" ? (
      <Text size="large">Plano: no power to check. Check the fit and the finish.</Text>
    ) : (
      <Pair>
        {(eye) => {
          const power = packet.lens?.[EYE_OF[eye]].as_cut;
          return (
            <>
              <PowerRow packet={packet} eye={eye} />
              {power && hasMeterPanel(packet.lens_type) ? <LensmeterPanel eye={eye} power={power} at="qc" /> : null}
            </>
          );
        }}
      </Pair>
    )}
    <Text size="large">If it fails, write what is off (&quot;L axis&quot;), never the numbers.</Text>
  </>
);
