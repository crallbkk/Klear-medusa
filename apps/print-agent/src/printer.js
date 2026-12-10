// Send ZPL to the printer: raw TCP (port 9100) or a device/file path.
import net from "node:net";
import { promises as fs } from "node:fs";

/** A printer failure carrying one of the backend's codes. */
export class PrinterError extends Error {
  /**
   * @param {"paper_out"|"offline"|"other"} code
   * @param {string} kind
   * @param {boolean} [maybeSent] some of the card may have reached the
   *   printer (a write that timed out, a connection that broke after it
   *   opened): the card may still print.
   */
  constructor(code, kind, maybeSent = false) {
    super(`printer ${code} (${kind})`);
    this.name = "PrinterError";
    this.code = code;
    this.kind = kind; // short error kind for logs, e.g. ECONNREFUSED
    this.maybeSent = maybeSent;
  }
}

const OFFLINE_NET = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);
const OFFLINE_FILE = new Set(["ENOENT", "ENODEV", "ENXIO", "EIO", "EBUSY", "EAGAIN", "ETIMEDOUT"]);

/**
 * Parse PRINTER: `tcp://host:9100` or `file:/dev/usb/lp0`
 * (`file:///dev/usb/lp0`, `file:C:/out/cards.zpl` also accepted).
 */
export function parsePrinter(spec) {
  if (typeof spec !== "string" || !spec) throw new Error("PRINTER is not set");
  if (spec.startsWith("tcp://")) {
    const url = new URL(spec);
    const port = url.port ? Number(url.port) : 9100;
    if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("PRINTER tcp address is not valid");
    }
    return { kind: "tcp", host: url.hostname.replace(/^\[|\]$/g, ""), port };
  }
  if (spec.startsWith("file:")) {
    let path = spec.slice("file:".length);
    if (path.startsWith("//")) path = path.slice(2);
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1); // file:///C:/...
    if (!path) throw new Error("PRINTER file path is empty");
    return { kind: "file", path };
  }
  throw new Error("PRINTER must start with tcp:// or file:");
}

function classifyNet(err) {
  const kind = err?.code || "unknown";
  return new PrinterError(OFFLINE_NET.has(kind) ? "offline" : "other", kind);
}

function sendTcp({ host, port }, data, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    const socket = net.connect({ host, port });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve();
    };
    // Before the connection opened nothing was sent: offline. After, the
    // bytes may be at the printer.
    const timer = setTimeout(
      () => finish(connected ? new PrinterError("offline", "timeout", true) : new PrinterError("offline", "connect_timeout")),
      timeoutMs,
    );
    socket.on("error", (err) => {
      const e = classifyNet(err);
      finish(connected ? new PrinterError(e.code, e.kind, true) : e);
    });
    socket.on("connect", () => {
      connected = true;
      socket.end(data, () => finish());
    });
  });
}

/**
 * Ask a Zebra-compatible printer for its host status (~HS). Returns
 * { paperOut, paused } or null when the printer does not answer in time
 * (non-Zebra printers do not; that is not an error). Connection failures
 * throw a PrinterError (offline).
 */
function queryTcpStatus({ host, port }, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = "";
    const socket = net.connect({ host, port });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(value);
    };
    // On timeout, whatever arrived (string 1 only, or nothing).
    const timer = setTimeout(() => finish(null, parseHostStatus(buf)), timeoutMs);
    socket.on("error", (err) => finish(classifyNet(err)));
    socket.on("connect", () => socket.write("~HS"));
    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      // Strings 1 and 2 carry the flags read; string 3 is not needed.
      if ((buf.match(/\x02[^\x03]*\x03/g) ?? []).length >= 2) finish(null, parseHostStatus(buf));
    });
  });
}

/**
 * The flags of a Zebra ~HS answer, or null if none arrived. String 1:
 * aaa,b,c,... (b paper out, c paused). String 2: mmm,n,o,p,... (o head
 * up, p ribbon out). A paused printer or one with its head open still
 * takes the label into its buffer and prints nothing.
 */
export function parseHostStatus(buf) {
  const strings = [...buf.matchAll(/\x02([^\x03]*)\x03/g)].map((m) => m[1].split(","));
  if (strings.length === 0) return null;
  const [one, two] = strings;
  return {
    paperOut: one[1] === "1",
    paused: one[2] === "1",
    headUp: two?.[2] === "1",
    // Only in thermal transfer mode (q = 1): a direct thermal printer has
    // no ribbon, and some report "ribbon out" all the time.
    ribbonOut: two?.[3] === "1" && two?.[4] === "1",
  };
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {string} spec PRINTER env value
 * @param {{ timeoutMs?: number, statusTimeoutMs?: number }} [opts]
 */
export function createPrinter(spec, opts = {}) {
  const target = parsePrinter(spec);
  const timeoutMs = opts.timeoutMs ?? 15000;
  const statusTimeoutMs = opts.statusTimeoutMs ?? 1500;

  return {
    kind: target.kind,

    /** Throws PrinterError if the printer is known not to be ready. */
    async checkReady() {
      if (target.kind !== "tcp") return;
      const status = await queryTcpStatus(target, statusTimeoutMs);
      if (status?.paperOut) throw new PrinterError("paper_out", "paper_out");
      // It would take the label and print nothing: the card would be
      // reported printed. Treated as offline (not the card's fault).
      if (status?.paused) throw new PrinterError("offline", "paused");
      if (status?.headUp) throw new PrinterError("offline", "head_open");
      if (status?.ribbonOut) throw new PrinterError("offline", "ribbon_out");
    },

    /** Send one label. Resolves once the bytes are handed to the printer. */
    async send(zpl) {
      const data = Buffer.from(zpl, "utf8");
      if (target.kind === "tcp") return sendTcp(target, data, timeoutMs);
      try {
        // Append, so a plain file used for testing keeps every card; a
        // device node ignores the flag.
        await withTimeout(
          fs.writeFile(target.path, data, { flag: "a" }),
          timeoutMs,
          () => new PrinterError("offline", "timeout", true),
        );
      } catch (err) {
        if (err instanceof PrinterError) throw err;
        const kind = err?.code || "unknown";
        throw new PrinterError(OFFLINE_FILE.has(kind) ? "offline" : "other", kind);
      }
    },
  };
}
