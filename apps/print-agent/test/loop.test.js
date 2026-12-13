import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createApi } from "../src/api.js";
import { createPrinter, parseHostStatus, PrinterError } from "../src/printer.js";
import { createAgent, isDevicePath, loadConfig } from "../src/main.js";
import { sampleCard } from "./fixtures.js";

const SECRET = "s".repeat(24) + "-test-secret-0123456789";

/** Fake backend. `state.pending` is served; calls are recorded. */
function fakeBackend() {
  const state = { pending: [], status: 200, calls: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      state.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${SECRET}`) {
        res.writeHead(401).end();
        return;
      }
      if (state.status !== 200) {
        res.writeHead(state.status).end("down");
        return;
      }
      if (req.method === "GET" && req.url === "/lab-print/pending") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cards: state.pending }));
        return;
      }
      if (req.method === "POST" && /^\/lab-print\/[^/]+\/(done|failed)$/.test(req.url)) {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.url = `http://127.0.0.1:${server.address().port}`;
      resolve({ state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

async function closedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function capture() {
  const lines = [];
  const log = (event, fields = {}) => lines.push(JSON.stringify({ event, ...fields }));
  return { lines, log };
}

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "print-agent-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("prints each pending card to the file printer and calls done", async () => {
  const be = await fakeBackend();
  try {
    const file = path.join(dir, "ok.zpl");
    be.state.pending = [
      { print_id: "lprint_1", card: sampleCard() },
      { print_id: "lprint_2", card: sampleCard({ job_ref_short: "lab-22222222" }) },
    ];
    const { lines, log } = capture();
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${file}`),
      log,
    });
    const result = await agent.runOnce();
    assert.equal(result.printed, 2);

    const out = await readFile(file, "utf8");
    assert.equal((out.match(/\^XA/g) || []).length, 2);
    assert.ok(out.includes("lab-22222222"));

    const posts = be.state.calls.filter((c) => c.method === "POST");
    assert.deepEqual(
      posts.map((c) => c.url),
      ["/lab-print/lprint_1/done", "/lab-print/lprint_2/done"],
    );
    assert.ok(be.state.calls.every((c) => c.auth === `Bearer ${SECRET}`));

    // Logs: ids and counts only, never the secret or card content.
    const all = lines.join("\n");
    assert.ok(!all.includes(SECRET));
    for (const leak of ["-2.25", "LENS-SV", "Trace", "Ava Black", "lab-9C0D1E7A", "labjob_"]) {
      assert.ok(!all.includes(leak), `log leaks ${leak}`);
    }

    // Offered again at once (done lost): not printed twice, done re-sent.
    be.state.calls.length = 0;
    be.state.pending = [{ print_id: "lprint_1", card: sampleCard() }];
    const again = await agent.runOnce();
    assert.equal(again.printed, 0);
    assert.equal((await readFile(file, "utf8")).match(/\^XA/g).length, 2);
    assert.deepEqual(
      be.state.calls.filter((c) => c.method === "POST").map((c) => c.url),
      ["/lab-print/lprint_1/done"],
    );
  } finally {
    await be.close();
  }
});

test("re-offered after 2 minutes: confirmed again, not reprinted; after 20 minutes it prints again", async () => {
  const be = await fakeBackend();
  try {
    const file = path.join(dir, "reoffer.zpl");
    let clock = 1_000_000;
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${file}`),
      log: () => {},
      now: () => clock,
    });
    be.state.pending = [{ print_id: "lprint_9", card: sampleCard() }];
    await agent.runOnce();
    clock += 2 * 60 * 1000 + 1;
    const again = await agent.runOnce();
    assert.equal(again.printed, 0);
    assert.equal(again.skipped, 1);
    assert.equal((await readFile(file, "utf8")).match(/\^XA/g).length, 1);
    clock += 20 * 60 * 1000 + 1;
    const r = await agent.runOnce();
    assert.equal(r.printed, 1);
    assert.equal((await readFile(file, "utf8")).match(/\^XA/g).length, 2);
  } finally {
    await be.close();
  }
});

test("printer unreachable: no cards are taken, so no attempt is used up (spec 4.5.5)", async () => {
  const be = await fakeBackend();
  try {
    const port = await closedPort();
    be.state.pending = [
      { print_id: "lprint_a", card: sampleCard() },
      { print_id: "lprint_b", card: sampleCard() },
    ];
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`tcp://127.0.0.1:${port}`, { timeoutMs: 8000, statusTimeoutMs: 8000 }),
      log: () => {},
    });
    const r = await agent.runOnce();
    assert.equal(r.ok, false);
    assert.equal(r.offered, 0);
    // Not even asked: asking claims the cards and records the print.
    assert.equal(be.state.calls.length, 0);
  } finally {
    await be.close();
  }
});

test("missing device path is reported offline", async () => {
  const be = await fakeBackend();
  try {
    be.state.pending = [{ print_id: "lprint_d", card: sampleCard() }];
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${path.join(dir, "no-such-dir", "lp0")}`),
      log: () => {},
    });
    await agent.runOnce();
    const post = be.state.calls.find((c) => c.method === "POST");
    assert.equal(post.url, "/lab-print/lprint_d/failed");
    assert.deepEqual(JSON.parse(post.body), { code: "offline" });
  } finally {
    await be.close();
  }
});

test("malformed card is reported failed 'other' and the batch continues", async () => {
  const be = await fakeBackend();
  try {
    const file = path.join(dir, "bad.zpl");
    be.state.pending = [
      { print_id: "lprint_bad", card: { nope: true } },
      { print_id: "lprint_good", card: sampleCard() },
    ];
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${file}`),
      log: () => {},
    });
    const r = await agent.runOnce();
    assert.equal(r.printed, 1);
    const posts = be.state.calls.filter((c) => c.method === "POST");
    assert.deepEqual(posts.map((c) => c.url), ["/lab-print/lprint_bad/failed", "/lab-print/lprint_good/done"]);
    assert.deepEqual(JSON.parse(posts[0].body), { code: "other" });
  } finally {
    await be.close();
  }
});

test("backend 503 does not crash; the loop keeps polling and stops on abort", async () => {
  const be = await fakeBackend();
  try {
    be.state.status = 503;
    const { lines, log } = capture();
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${path.join(dir, "never.zpl")}`),
      log,
    });
    const r = await agent.runOnce();
    assert.equal(r.ok, false);
    assert.ok(lines.some((l) => l.includes('"kind":"http_503"')));

    const ctrl = new AbortController();
    const running = agent.run(ctrl.signal, 20);
    await new Promise((res) => setTimeout(res, 150));
    ctrl.abort();
    await running; // resolves: no throw, clean stop
    const polls = be.state.calls.filter((c) => c.url === "/lab-print/pending").length;
    assert.ok(polls >= 3, `kept polling (${polls})`);
  } finally {
    await be.close();
  }
});

test("backend unreachable does not crash", async () => {
  const port = await closedPort();
  const { lines, log } = capture();
  const agent = createAgent({
    api: createApi({ baseUrl: `http://127.0.0.1:${port}`, secret: SECRET }),
    printer: createPrinter(`file:${path.join(dir, "never2.zpl")}`),
    log,
  });
  const r = await agent.runOnce();
  assert.equal(r.ok, false);
  assert.ok(lines.some((l) => l.includes("poll_failed")));
});

test("config: refuses a short secret, plain http to a remote host, bad PRINTER", () => {
  const ok = { LMS_BASE_URL: "https://api.example.com", LMS_PRINT_AGENT_SECRET: SECRET, PRINTER: "tcp://10.0.0.5:9100" };
  const c = loadConfig(ok);
  assert.equal(c.pollMs, 10000);
  assert.equal(c.baseUrl, "https://api.example.com");
  assert.throws(() => loadConfig({ ...ok, LMS_PRINT_AGENT_SECRET: "short" }), /at least 32/);
  assert.throws(() => loadConfig({ ...ok, LMS_PRINT_AGENT_SECRET: undefined }), /LMS_PRINT_AGENT_SECRET/);
  assert.throws(() => loadConfig({ ...ok, LMS_BASE_URL: "http://api.example.com" }), /https/);
  assert.doesNotThrow(() => loadConfig({ ...ok, LMS_BASE_URL: "http://localhost:9000" }));
  assert.throws(() => loadConfig({ ...ok, PRINTER: "lpt1" }), /PRINTER/);
  assert.throws(() => loadConfig({ ...ok, POLL_SECONDS: "0" }), /POLL_SECONDS/);
  // error messages never carry the secret
  try {
    loadConfig({ ...ok, LMS_BASE_URL: "nope" });
  } catch (err) {
    assert.ok(!err.message.includes(SECRET));
  }
});

test("after a printer failure the agent does not ask again for a minute", async () => {
  const be = await fakeBackend();
  try {
    be.state.pending = [{ print_id: "lprint_p", card: sampleCard() }];
    let clock = 1_000_000;
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${path.join(dir, "no-such-dir-2", "lp0")}`),
      log: () => {},
      now: () => clock,
    });
    await agent.runOnce();
    const asked = () => be.state.calls.filter((c) => c.method === "GET").length;
    assert.equal(asked(), 1);
    clock += 30_000;
    await agent.runOnce();
    assert.equal(asked(), 1);
    clock += 31_000;
    await agent.runOnce();
    assert.equal(asked(), 2);
  } finally {
    await be.close();
  }
});

test("a plain file as the printer is refused unless it is a test", () => {
  const env = {
    LMS_BASE_URL: "https://api.example.com",
    LMS_PRINT_AGENT_SECRET: "s".repeat(40),
    PRINTER: "file:./cards.zpl",
  };
  assert.throws(() => loadConfig(env), /PRINT_AGENT_TEST_FILE/);
  assert.equal(loadConfig({ ...env, PRINT_AGENT_TEST_FILE: "1" }).printer, "file:./cards.zpl");
  assert.equal(loadConfig({ ...env, PRINTER: "file:/dev/usb/lp0" }).printer, "file:/dev/usb/lp0");
});

test("when the printer fails mid-batch, the cards not printed are reported failed, not left as sent", async () => {
  const be = await fakeBackend();
  try {
    be.state.pending = [
      { print_id: "lprint_1", card: sampleCard() },
      { print_id: "lprint_2", card: sampleCard() },
      { print_id: "lprint_3", card: sampleCard() },
    ];
    const agent = createAgent({
      api: createApi({ baseUrl: be.state.url, secret: SECRET }),
      printer: createPrinter(`file:${path.join(dir, "no-such-dir-3", "lp0")}`),
      log: () => {},
    });
    await agent.runOnce();
    const posts = be.state.calls.filter((c) => c.method === "POST").map((c) => [c.url, JSON.parse(c.body).code]);
    assert.deepEqual(posts, [
      ["/lab-print/lprint_1/failed", "offline"],
      ["/lab-print/lprint_2/failed", "offline"],
      ["/lab-print/lprint_3/failed", "offline"],
    ]);
  } finally {
    await be.close();
  }
});

test("a device path must really be under /dev, not /dev/shm, and a character device", () => {
  const chr = () => ({ isCharacterDevice: () => true });
  const plain = () => ({ isCharacterDevice: () => false });
  const missing = () => {
    throw Object.assign(new Error("nope"), { code: "ENOENT" });
  };
  assert.equal(isDevicePath("/dev/usb/lp0", chr), true);
  assert.equal(isDevicePath("/dev/usb/lp0", missing), true);
  assert.equal(isDevicePath("/dev/usb/lp0", plain), false);
  assert.equal(isDevicePath("/dev/../tmp/x", missing), false);
  assert.equal(isDevicePath("/dev/shm/cards.zpl", missing), false);
  assert.equal(isDevicePath("C:/x", missing), false);
  for (const p of ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/stdout", "/dev/fd/1"]) {
    assert.equal(isDevicePath(p, chr), false, p);
  }
  assert.equal(isDevicePath("./cards.zpl", missing), false);
});

test("a card printed earlier in this run and given back after a printer fault is confirmed, not failed", async () => {
  const be = await fakeBackend();
  try {
    let fail = false;
    const printer = {
      kind: "fake",
      checkReady: async () => {},
      send: async () => {
        if (fail) throw new PrinterError("paper_out", "test");
      },
    };
    let clock = 1_000_000;
    const agent = createAgent({ api: createApi({ baseUrl: be.state.url, secret: SECRET }), printer, log: () => {}, now: () => clock });
    be.state.pending = [{ print_id: "lprint_old", card: sampleCard() }];
    await agent.runOnce();
    fail = true;
    clock += 3 * 60 * 1000;
    be.state.calls.length = 0;
    be.state.pending = [
      { print_id: "lprint_new", card: sampleCard() },
      { print_id: "lprint_old", card: sampleCard() },
    ];
    await agent.runOnce();
    const posts = be.state.calls.filter((c) => c.method === "POST").map((c) => c.url);
    assert.deepEqual(posts, ["/lab-print/lprint_new/failed", "/lab-print/lprint_old/done"]);
  } finally {
    await be.close();
  }
});

test("a send that timed out is not reported (it may still print); the rest of the batch is given back", async () => {
  const be = await fakeBackend();
  try {
    const printer = {
      kind: "fake",
      checkReady: async () => {},
      send: async () => {
        throw new PrinterError("offline", "timeout", true);
      },
    };
    const agent = createAgent({ api: createApi({ baseUrl: be.state.url, secret: SECRET }), printer, log: () => {} });
    be.state.pending = [
      { print_id: "lprint_t1", card: sampleCard() },
      { print_id: "lprint_t2", card: sampleCard() },
    ];
    await agent.runOnce();
    const posts = be.state.calls.filter((c) => c.method === "POST").map((c) => c.url);
    assert.deepEqual(posts, ["/lab-print/lprint_t2/failed"]);
  } finally {
    await be.close();
  }
});

test("a send that failed before the printer connection opened is reported offline", async () => {
  const be = await fakeBackend();
  try {
    const printer = {
      kind: "fake",
      checkReady: async () => {},
      send: async () => {
        throw new PrinterError("offline", "connect_timeout");
      },
    };
    const agent = createAgent({ api: createApi({ baseUrl: be.state.url, secret: SECRET }), printer, log: () => {} });
    be.state.pending = [{ print_id: "lprint_c1", card: sampleCard() }];
    await agent.runOnce();
    const posts = be.state.calls.filter((c) => c.method === "POST").map((c) => [c.url, JSON.parse(c.body).code]);
    assert.deepEqual(posts, [["/lab-print/lprint_c1/failed", "offline"]]);
  } finally {
    await be.close();
  }
});

test("reads paper out, paused, head open and ribbon out from a Zebra ~HS answer", () => {
  const s1 = (b, c) => `\x02030,${b},${c},1245,000,0,0,0,000,0,0,0\x03\r\n`;
  const s2 = (o, p, q = 1) => `\x02001,0,${o},${p},${q},2,4,0,00000000,1,000\x03\r\n`;
  assert.equal(parseHostStatus(""), null);
  assert.deepEqual(parseHostStatus(s1(0, 0) + s2(0, 0)), { paperOut: false, paused: false, headUp: false, ribbonOut: false });
  assert.equal(parseHostStatus(s1(1, 0)).paperOut, true);
  assert.equal(parseHostStatus(s1(0, 1)).paused, true);
  assert.equal(parseHostStatus(s1(0, 0) + s2(1, 0)).headUp, true);
  assert.equal(parseHostStatus(s1(0, 0) + s2(0, 1)).ribbonOut, true);
  // A direct thermal printer has no ribbon: "ribbon out" is ignored there.
  assert.equal(parseHostStatus(s1(0, 0) + s2(0, 1, 0)).ribbonOut, false);
  // String 1 only (the rest did not arrive in time): read what is there.
  assert.equal(parseHostStatus(s1(0, 1)).headUp, false);
});

test("a paused TCP printer is not sent the card: the check reports it offline", async () => {
  const server = net.createServer((sock) => {
    sock.on("data", () => sock.write(`\x02030,0,1,1245,000,0,0,0,000,0,0,0\x03\r\n\x02001,0,0,0,0,2,4,0,00000000,1,000\x03\r\n`));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const printer = createPrinter(`tcp://127.0.0.1:${server.address().port}`);
    await assert.rejects(printer.checkReady(), (e) => e instanceof PrinterError && e.code === "offline" && e.kind === "paused");
  } finally {
    server.close();
  }
});
