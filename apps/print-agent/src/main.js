// The print agent loop. Logs print ids, counts and error kinds only: never
// the secret, never card content (cards carry prescriptions).
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { createApi } from "./api.js";
import { createPrinter, parsePrinter, PrinterError } from "./printer.js";
import { renderCard, CardError } from "./zpl.js";

const REOFFER_MS = 2 * 60 * 1000;
/** How long the agent stops asking for cards after the printer failed. */
const PRINTER_PAUSE_MS = 60 * 1000;
const MIN_SECRET_LENGTH = 32;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Read and check config from env. Throws with a message naming the bad variable. */
export function loadConfig(env = process.env) {
  const secret = env.LMS_PRINT_AGENT_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`LMS_PRINT_AGENT_SECRET must be set and at least ${MIN_SECRET_LENGTH} characters`);
  }
  let base;
  try {
    base = new URL(env.LMS_BASE_URL ?? "");
  } catch {
    throw new Error("LMS_BASE_URL must be a URL, e.g. https://api.example.com");
  }
  if (base.protocol !== "https:" && !(base.protocol === "http:" && LOCAL_HOSTS.has(base.hostname))) {
    // The bearer token gives read access to prescriptions: never send it in clear.
    throw new Error("LMS_BASE_URL must use https:// (http:// is allowed for localhost only)");
  }
  const target = parsePrinter(env.PRINTER); // throws a message naming PRINTER
  // A plain file keeps every card it is sent, prescriptions included: for
  // testing only, never left on in the lab by mistake.
  if (target.kind === "file" && env.PRINT_AGENT_TEST_FILE !== "1" && !isDevicePath(target.path)) {
    throw new Error("PRINTER=file: must name a device such as /dev/usb/lp0 (a plain file needs PRINT_AGENT_TEST_FILE=1, for testing only)");
  }
  const pollRaw = env.POLL_SECONDS ?? "10";
  const poll = Number(pollRaw);
  if (!Number.isFinite(poll) || poll < 1 || poll > 3600) {
    throw new Error("POLL_SECONDS must be a number from 1 to 3600");
  }
  return {
    baseUrl: base.origin + base.pathname.replace(/\/+$/, ""),
    secret,
    printer: env.PRINTER,
    pollMs: Math.round(poll * 1000),
  };
}

/**
 * A printer device on Linux: under /dev once `..` is resolved, not the
 * /dev/shm memory filesystem, and a character device if it exists now (a
 * USB printer not plugged in yet may not).
 */
export function isDevicePath(p, stat = (q) => fs.statSync(q)) {
  if (!p.startsWith("/")) return false;
  const norm = path.posix.normalize(p);
  if (!norm.startsWith("/dev/") || norm.startsWith("/dev/shm/")) return false;
  // Character devices that swallow or invent data: every card would be
  // reported printed while nothing prints.
  if (/^\/dev\/(null|zero|full|u?random|tty|console|stdout|stderr|fd\/.*)$/.test(norm)) return false;
  let st;
  try {
    st = stat(norm);
  } catch {
    return true;
  }
  return st.isCharacterDevice();
}

/** One JSON line a log entry. Callers pass only ids, counts and kinds. */
export function makeLogger(write = (line) => process.stdout.write(line + "\n")) {
  return (event, fields = {}) => {
    write(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * @param {{ api: ReturnType<typeof createApi>, printer: ReturnType<typeof createPrinter>,
 *           log: (event: string, fields?: object) => void, now?: () => number }} deps
 */
export function createAgent({ api, printer, log, now = Date.now }) {
  /** print_id -> time it was last printed in this process run */
  const printed = new Map();
  /** After the printer failed, no poll until this time: a card is not taken
   *  (and a print attempt used up) while the printer cannot print it. */
  let pausedUntil = 0;

  function forget() {
    const cutoff = now() - 10 * REOFFER_MS;
    for (const [id, at] of printed) if (at < cutoff) printed.delete(id);
  }

  async function report(id, outcome, code) {
    try {
      if (outcome === "done") await api.done(id);
      else await api.failed(id, code);
      return true;
    } catch (err) {
      log("report_failed", { print_id: id, outcome, kind: err?.kind || "unknown" });
      return false;
    }
  }

  /** Poll once and work through the batch. Never throws. */
  async function runOnce(signal) {
    const counts = { offered: 0, printed: 0, failed: 0, skipped: 0 };
    if (now() < pausedUntil) return { ok: false, ...counts };
    // Ask for cards only when the printer can print them (spec 4.5.5). While
    // it cannot, the agent does not poll, and after 5 minutes every lab
    // screen says the card printer is offline.
    try {
      await printer.checkReady();
    } catch (err) {
      log("printer_not_ready", { kind: err instanceof PrinterError ? err.kind : "unknown", code: err instanceof PrinterError ? err.code : "other" });
      return { ok: false, ...counts };
    }
    let items;
    try {
      items = await api.getPending();
    } catch (err) {
      log("poll_failed", { kind: err?.kind || "unknown" });
      return { ok: false, ...counts };
    }
    counts.offered = items.length;
    forget();

    // Cards taken but not printed are reported failed, so none is left
    // counted as on paper (spec 4.5.5): stopping, or the printer failing.
    // One printed already in this run (its done lost) is confirmed instead.
    const giveBack = async (from, code) => {
      for (const rest of items.slice(from)) {
        const rid = typeof rest?.print_id === "string" ? rest.print_id : "";
        if (!rid) continue;
        await (printed.has(rid) ? report(rid, "done") : report(rid, "failed", code));
      }
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (signal?.aborted) {
        await giveBack(i, "offline");
        break;
      }
      const id = typeof item?.print_id === "string" ? item.print_id : "";
      if (!id) {
        counts.skipped += 1;
        log("bad_item", { kind: "no_print_id" });
        continue;
      }

      // Printed already in this run (remembered for 20 minutes) and offered
      // again: the earlier `done` must not have landed. Confirm again, do
      // not reprint. The backend re-offers only after 2 minutes, so a
      // shorter memory would never catch it.
      if (printed.has(id)) {
        counts.skipped += 1;
        log("duplicate_skipped", { print_id: id });
        await report(id, "done");
        continue;
      }

      let zpl;
      try {
        zpl = renderCard(item.card);
      } catch (err) {
        counts.failed += 1;
        log("render_failed", { print_id: id, kind: err instanceof CardError ? "bad_card" : "render_error" });
        await report(id, "failed", "other");
        continue;
      }

      try {
        await printer.checkReady();
        await printer.send(zpl);
      } catch (err) {
        const code = err instanceof PrinterError ? err.code : "other";
        counts.failed += 1;
        log("print_failed", { print_id: id, code, kind: err instanceof PrinterError ? err.kind : "unknown" });
        if (err instanceof PrinterError && err.maybeSent) {
          // The data may still reach the printer (a write that outlives its
          // timeout, bytes the kernel delivers after the socket closes):
          // not reported, so the card stays "may be on paper" and is
          // offered again after the wait. Stop for a minute.
          pausedUntil = now() + PRINTER_PAUSE_MS;
          await giveBack(i + 1, "offline");
          break;
        }
        await report(id, "failed", code);
        // Printer unreachable or out of paper: the rest of the batch would
        // fail the same way. Stop, and do not ask again for a minute.
        if (code === "offline" || code === "paper_out") {
          pausedUntil = now() + PRINTER_PAUSE_MS;
          await giveBack(i + 1, code);
          break;
        }
        continue;
      }

      printed.set(id, now());
      counts.printed += 1;
      log("printed", { print_id: id });
      await report(id, "done");
    }

    if (counts.offered > 0) log("batch", counts);
    return { ok: true, ...counts };
  }

  /** Loop until `signal` aborts. Finishes the card in hand before stopping. */
  async function run(signal, pollMs) {
    while (!signal.aborted) {
      try {
        await runOnce(signal);
      } catch (err) {
        // runOnce does not throw; this is a last guard so the loop never dies.
        log("loop_error", { kind: err?.name || "unknown" });
      }
      await sleep(pollMs, signal);
    }
  }

  return { runOnce, run };
}

async function start() {
  const log = makeLogger();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Config messages name the variable, never its value.
    log("config_error", { message: err.message });
    process.exitCode = 1;
    return;
  }
  const api = createApi({ baseUrl: config.baseUrl, secret: config.secret });
  const printer = createPrinter(config.printer);
  const agent = createAgent({ api, printer, log });

  const controller = new AbortController();
  const stop = (sig) => {
    if (controller.signal.aborted) return;
    log("stopping", { signal: sig });
    controller.abort();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("unhandledRejection", (err) => log("unhandled_rejection", { kind: err?.name || "unknown" }));

  log("started", { printer: printer.kind, poll_seconds: config.pollMs / 1000 });
  await agent.run(controller.signal, config.pollMs);
  log("stopped");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}
