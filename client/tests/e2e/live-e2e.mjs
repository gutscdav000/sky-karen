// End-to-end run of the live chain with no live credits:
//   OpenSky stub -> Rust server (/api/v1) -> Vite preview proxy -> browser.
// `npm run test:e2e` builds the client first; this script builds the server
// (cargo, debug), starts every process, runs the checks, and stops them all.
// Needs Google Chrome, cargo, and free local ports.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { preview } from "vite";
import {
  startOpenSkyStub,
  STUB_MAX_SPEED_MPS,
  STUB_TURNING,
} from "./opensky-stub.mjs";

const CLIENT_DIR = path.resolve(fileURLToPath(import.meta.url), "../../..");
const SERVER_DIR = path.resolve(CLIENT_DIR, "../server");
// Short server intervals so the run takes about a minute.
const POLL_S = 5; // the governor's minimum interval
const IDLE_S = 6;
// The client's draw delay, set through the URL to prove it is configurable.
const DELAY_S = 8;
const MOVING = ["a4d849", "3c6444", "4ca1b2"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text) => console.log(`e2e: ${text}`);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function buildServer() {
  step("building the server (cargo build)");
  const r = spawnSync("cargo", ["build", "--quiet", "--bin", "sky-karen"], {
    cwd: SERVER_DIR,
    stdio: "inherit",
  });
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status})`);
  const target = process.env.CARGO_TARGET_DIR
    ? path.resolve(SERVER_DIR, process.env.CARGO_TARGET_DIR)
    : path.join(SERVER_DIR, "target");
  return path.join(target, "debug", "sky-karen");
}

/** Starts the server against the stub. No real credential reaches it. */
function startServer(binary, port, stubUrl, log) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENSKY_CLIENT_ID: "e2e-dummy",
    OPENSKY_CLIENT_SECRET: "e2e-dummy-secret",
    OPENSKY_API_BASE_URL: `${stubUrl}/api/`,
    OPENSKY_TOKEN_URL: `${stubUrl}/token`,
    // ADSB.lol goes to the stub too. Only the free route lookup that
    // /aircraft makes is expected; any other call shows up as `other`.
    ADSB_LOL_API_BASE_URL: `${stubUrl}/adsblol/`,
    LIVE_OVERVIEW_INTERVAL_SECS: String(POLL_S),
    LIVE_FOCUS_INTERVAL_SECS: String(POLL_S),
    LIVE_IDLE_TIMEOUT_SECS: String(IDLE_S),
    HTTP_BIND_ADDR: `127.0.0.1:${port}`,
    ENRICHMENT_DATA_DIR: path.join(SERVER_DIR, "tests/fixtures/enrichment"),
    RUST_LOG: "warn",
  };
  const child = spawn(binary, [], { cwd: SERVER_DIR, env });
  child.stdout.on("data", (d) => log.push(String(d)));
  child.stderr.on("data", (d) => log.push(String(d)));
  return child;
}

async function waitForStatus(api, child) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (child.exitCode !== null)
      throw new Error(`the server exited with ${child.exitCode}`);
    try {
      const r = await fetch(`${api}/api/v1/status`);
      if (r.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  throw new Error("the server did not answer /api/v1/status within 30 s");
}

/** Great-circle distance in metres. */
function metres(a, b) {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** Samples each aircraft's drawn position on every animation frame. */
function sampleFrames(page, ids, ms) {
  return page.evaluate(
    ([ids, ms]) =>
      new Promise((resolve) => {
        const out = [];
        const end = performance.now() + ms;
        const frame = () => {
          const probe = globalThis.skyKarenProbe;
          const now = probe.now();
          for (const f of probe.flights())
            if (ids.includes(f.icao24))
              out.push({
                id: f.icao24,
                now,
                lon: f.lon,
                lat: f.lat,
                heading: f.heading,
                opacity: f.opacity ?? 1,
              });
          if (performance.now() < end) requestAnimationFrame(frame);
          else resolve(out);
        };
        requestAnimationFrame(frame);
      }),
    [ids, ms],
  );
}

/** Asserts that one aircraft moved at a plausible speed with no jump. */
function checkSmooth(id, samples) {
  const s = samples.filter((x) => x.id === id && x.opacity > 0);
  assert.ok(s.length > 60, `${id}: only ${s.length} visible frames`);
  let path = 0;
  let worst = 0;
  for (let i = 1; i < s.length; i++) {
    const d = metres(s[i - 1], s[i]);
    const dt = s[i].now - s[i - 1].now;
    path += d;
    if (dt <= 0) {
      assert.ok(d < 1, `${id}: moved ${d.toFixed(1)} m with no time step`);
      continue;
    }
    worst = Math.max(worst, d / dt);
  }
  const span = s.at(-1).now - s[0].now;
  const mean = path / span;
  // A frame-to-frame speed above 1.5× the fastest stub aircraft is a jump.
  assert.ok(
    worst <= 1.5 * STUB_MAX_SPEED_MPS,
    `${id}: jump of ${worst.toFixed(0)} m/s between frames`,
  );
  assert.ok(mean > 100, `${id}: mean speed ${mean.toFixed(0)} m/s, not moving`);
  return { frames: s.length, span, mean, worst };
}

function headingChange(id, samples) {
  const s = samples.filter((x) => x.id === id && x.opacity > 0);
  let turn = 0;
  for (let i = 1; i < s.length; i++)
    turn += ((s[i].heading - s[i - 1].heading + 540) % 360) - 180;
  return turn;
}

const stub = await startOpenSkyStub();
const statesAt = () =>
  stub.requests.filter((r) => r.kind === "states").map((r) => r.at);
const log = [];
/** The page's /api/v1/live responses, printed when a check fails. */
const liveLog = [];
/** Position times of the turning aircraft that reached the page. */
const turnTimes = [];
let server;
let site;
let browser;
const stopServer = () => server?.exitCode === null && server.kill("SIGKILL");
process.on("exit", stopServer);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => process.exit(130));
try {
  const binary = buildServer();
  const port = await freePort();
  const api = `http://127.0.0.1:${port}`;
  server = startServer(binary, port, stub.url, log);
  await waitForStatus(api, server);
  step(`server on ${api}, OpenSky stub on ${stub.url}`);

  // No viewer, no polls: /status does not count as a viewer.
  await sleep(3000);
  await fetch(`${api}/api/v1/status`);
  assert.deepEqual(statesAt(), [], "the server polled before any viewer");

  site = await preview({
    logLevel: "warn",
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": api } },
  });
  const url = site.resolvedUrls.local[0];
  browser = await chromium.launch({
    channel: "chrome",
    args: ["--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  let openedAt = Date.now();
  page.on("pageerror", (error) => errors.push(error.message));
  const viewerIds = new Set();
  page.on("request", (r) => {
    if (r.url().includes("/api/v1/live"))
      viewerIds.add(r.headers()["x-viewer-id"]);
  });
  page.on("response", async (r) => {
    if (!r.url().includes("/api/v1/live")) return;
    const at = ((Date.now() - openedAt) / 1000).toFixed(1);
    const q = new URL(r.url()).search;
    let what = "";
    if (r.status() === 200) {
      const b = await r.json().catch(() => null);
      const i = b?.upd.id.indexOf(STUB_TURNING) ?? -1;
      if (i >= 0) turnTimes.push(b.upd.t[i]);
      what = `epoch ${b?.epoch} full ${b?.full} rows ${b?.upd.id.length} t ${b?.upd.t[i]} server ${b?.server_time}`;
    }
    liveLog.push(`+${at}s ${r.status()} ${q} ${what}`);
  });
  openedAt = Date.now();
  await page.goto(`${url}?source=live&delay=${DELAY_S}&probe`);
  await page.locator("canvas[data-engine]").waitFor();

  // The URL's draw delay reaches the badge.
  assert.equal(
    (await page.locator("#live").textContent()).trim(),
    `LIVE · ~${DELAY_S}s`,
  );

  // Aircraft appear through server, proxy, poller and motion model.
  await page.waitForFunction(
    (n) =>
      globalThis.skyKarenProbe.flights().filter((f) => (f.opacity ?? 1) > 0)
        .length >= n,
    4,
  );
  const firstPoll = statesAt()[0];
  assert.ok(firstPoll >= openedAt, "the first poll came before the page");
  step(`aircraft drawn; first poll ${firstPoll - openedAt} ms after open`);
  const feed = page.locator("#feed");
  if (await feed.count())
    assert.notEqual((await feed.textContent()).trim(), "Offline");

  // Sample only once the draw time has passed the first report: before it,
  // the model extrapolates backwards from one sample, in a straight line.
  const end = Date.now() + 20_000;
  while (turnTimes.length === 0 && Date.now() < end) await sleep(100);
  assert.ok(turnTimes.length, `no /live row for ${STUB_TURNING}`);
  await page.waitForFunction(
    (t) => globalThis.skyKarenProbe.now() >= t,
    turnTimes[0],
  );
  // Smooth motion over several seconds, sampled on every frame.
  const samples = await sampleFrames(page, MOVING, 6000);
  for (const id of MOVING) {
    const r = checkSmooth(id, samples);
    step(
      `${id}: ${r.frames} frames over ${r.span.toFixed(1)} s, ` +
        `mean ${r.mean.toFixed(0)} m/s, worst frame ${r.worst.toFixed(0)} m/s`,
    );
  }
  const turn = headingChange(STUB_TURNING, samples);
  // The stub turns at 140 / 6000 rad/s, 1.34 °/s: about 8° in 6 s.
  assert.ok(turn > 5, `${STUB_TURNING} turned only ${turn.toFixed(1)}°`);
  step(`${STUB_TURNING} turned ${turn.toFixed(1)}° while sampled`);

  // Selecting an aircraft fills the card from /api/v1/aircraft.
  const details = page.waitForResponse((r) =>
    r.url().endsWith("/api/v1/aircraft/a4d849"),
  );
  await page.locator("input[placeholder]").fill("AAL100");
  await page.locator("#results button", { hasText: "AAL100" }).first().click();
  assert.equal((await details).status(), 200);
  assert.equal(await page.locator("h2").textContent(), "AAL100");
  await page.locator("#reg", { hasText: "N401AN" }).waitFor();
  const route = await page.locator(".route").first().textContent();
  assert.match(route, /JFK/);
  assert.match(route, /LHR/);
  step("card: N401AN, JFK → LHR, from /api/v1/aircraft");
  // One viewer id for the whole page, as the server expects.
  assert.equal(viewerIds.size, 1, [...viewerIds].join(", "));
  assert.match([...viewerIds][0], /^[A-Za-z0-9_-]{1,64}$/);
  assert.deepEqual(errors, []);

  // /status shows the governor running against the stub.
  const status = await (await fetch(`${api}/api/v1/status`)).json();
  assert.equal(status.status, "ok", JSON.stringify(status));
  assert.notEqual(status.governor.tier, "exhausted");
  assert.equal(status.last_fetch.ok, true);
  assert.ok(Date.now() / 1000 - status.last_fetch.at < 2 * POLL_S + 2);
  assert.equal(status.intervals.overview_s, POLL_S);
  step(`status: tier ${status.governor.tier}, last fetch ok`);

  // Close the page: polling stops after the idle timeout.
  const closedAt = Date.now();
  await page.close();
  const quietBy = closedAt + (IDLE_S + POLL_S + 3) * 1000;
  await sleep(quietBy - Date.now() + POLL_S * 1000 + 1000);
  const late = statesAt().filter((at) => at > quietBy);
  assert.deepEqual(late, [], "the server kept polling without viewers");
  const polls = statesAt().length;
  const lastPoll = statesAt().at(-1);
  step(
    `${polls} polls; the last ${((lastPoll - closedAt) / 1000).toFixed(1)} s ` +
      `after the page closed (idle timeout ${IDLE_S} s)`,
  );
  const other = stub.requests.filter((r) => r.kind === "other");
  assert.deepEqual(other, [], "unexpected upstream requests (ADSB.lol?)");
  const routesets = stub.requests.filter((r) => r.kind === "routeset").length;
  step(`${routesets} ADSB.lol routeset lookups (stub answers no route)`);
  console.log("e2e: passed");
} catch (error) {
  console.error("e2e: FAILED. /api/v1/live responses:\n" + liveLog.join("\n"));
  console.error(
    "e2e: stub requests:\n" +
      stub.requests.map((r) => `${r.at} ${r.kind} ${r.path}`).join("\n"),
  );
  console.error("e2e: server log:\n" + log.join("").slice(-4000));
  throw error;
} finally {
  await browser?.close();
  await site?.close();
  if (server?.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([once(server, "exit"), sleep(5000)]);
    stopServer();
  }
  await stub.close();
}
