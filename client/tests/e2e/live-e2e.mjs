// End-to-end run of the live chain with no live credits:
//   OpenSky and ADSB.lol stubs -> Rust server (/api/v1) -> Vite preview
//   proxy -> browser.
// `npm run test:e2e` builds the client first; this script builds the server
// (cargo, debug), starts every process, runs the checks, and stops them all.
// Needs Google Chrome, cargo, and free local ports.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { launchBrowser, testPage } from "./harness.mjs";
import { preview } from "vite";
import {
  startOpenSkyStub,
  STUB_AIRCRAFT,
  STUB_MAX_SPEED_MPS,
  STUB_TURNING,
} from "./opensky-stub.mjs";
import { startAdsbLolStub, TRACED } from "./adsblol-stub.mjs";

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

/** Starts the server against the stubs. No real credential reaches it. */
function startServer(binary, port, stubUrl, adsbUrl, log) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENSKY_CLIENT_ID: "e2e-dummy",
    OPENSKY_CLIENT_SECRET: "e2e-dummy-secret",
    OPENSKY_API_BASE_URL: `${stubUrl}/api/`,
    OPENSKY_TOKEN_URL: `${stubUrl}/token`,
    // ADSB.lol goes to its own stub: the free route lookup that /aircraft
    // makes and the trace for flight mode. Any other call is `other`.
    ADSB_LOL_API_BASE_URL: `${adsbUrl}/`,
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

/** HH:MM:SS UTC of Unix seconds, as the playback bar shows it. */
const utc = (t) => new Date(t * 1000).toISOString().slice(11, 19);

/**
 * FLIGHT mode on the selected AAL100: the trace comes from the ADSB.lol stub
 * through the server, the path is drawn and credited, the bar scrubs it, and
 * Back to live returns to LIVE.
 */
/**
 * B-2: picking an airport asks the server for its region once the camera
 * settles, not at the next scheduled poll, and the region's aircraft draw.
 */
async function checkAirportRegion(page) {
  const [lon, lat] = [8.55835, 50.026706]; // FRA, near the turning stub
  const covers = (r) => {
    if (!r.url().includes("/api/v1/live")) return false;
    const bbox = new URL(r.url()).searchParams.get("bbox");
    if (!bbox) return false;
    const [w, s, e, n] = bbox.split(",").map(Number);
    return w <= lon && lon <= e && s <= lat && lat <= n;
  };
  await page.getByRole("combobox").fill("FRA");
  // Pick just after a poll, so the next scheduled one is POLL_S away.
  await page.waitForResponse((r) => r.url().includes("/api/v1/live"));
  const asked = page.waitForRequest(covers, { timeout: 15_000 });
  const pickedAt = Date.now();
  await page
    .getByRole("option", { name: /FRA Frankfurt Main Airport/ })
    .click();
  await asked;
  const afterS = (Date.now() - pickedAt) / 1000;
  assert.ok(
    afterS < POLL_S - 1.5,
    `the airport's box was asked ${afterS.toFixed(1)} s after the pick`,
  );
  await page.waitForFunction(
    (id) =>
      globalThis.skyKarenProbe
        .flights()
        .some((f) => f.icao24 === id && (f.opacity ?? 1) > 0),
    STUB_TURNING,
    { timeout: 10_000 },
  );
  step(
    `airport FRA: its box asked ${afterS.toFixed(1)} s after the pick, ` +
      `${STUB_TURNING} drawn ${((Date.now() - pickedAt) / 1000).toFixed(1)} s after`,
  );
}

/**
 * `answer`: the trace response, awaited from before the selection. The
 * selection may load the trace already, and flight mode then reuses it.
 */
async function checkFlightMode(page, answer) {
  const traced = STUB_AIRCRAFT.find((a) => a.icao24 === TRACED);
  await page.locator("#track").click();
  await page.locator("#flight").waitFor();
  const response = await answer;
  assert.equal(response.status(), 200);
  const trace = await response.json();
  assert.equal(trace.legs.length, 2, JSON.stringify(trace).slice(0, 400));
  const leg = trace.legs[1];
  assert.equal(leg.ongoing, true, "the current leg is not ongoing");
  assert.equal(trace.stale_reason, null);

  // The path is drawn, and ADSB.lol is credited in the panel and the bar.
  await page.locator('#map[data-trace-legs="2"]').waitFor();
  const state = page.locator("#trace-state.found");
  await state.waitFor();
  assert.match(await state.textContent(), /^2 legs · \d+ positions$/);
  const credit = page.locator("#trace-credit");
  assert.ok(await credit.isVisible());
  assert.match(await credit.textContent(), /ADSB\.lol/);
  const attribution = page.locator("#attribution");
  assert.ok(await attribution.isVisible());
  assert.match(await attribution.textContent(), /ADSB\.lol/);
  step(`flight mode: ${await state.textContent()}, ADSB.lol credited`);

  // The bar starts at the live end, where the aircraft is live.
  const timeline = page.locator("#timeline");
  await page.locator('#timeline[data-at="live"]').waitFor();
  assert.ok(await page.locator("#live").isVisible());
  const liveTime = (await page.locator("#scrub-time").textContent()).trim();
  const liveLat = Number(await timeline.getAttribute("data-lat"));
  const liveLon = Number(await timeline.getAttribute("data-lon"));

  // Pause, so the shown time holds still after the scrub.
  await page.locator('#play[title="Pause"]').click();
  await page.locator('#play[title="Play"]').waitFor();
  // Scrub to half a step after the middle report of the current leg: the
  // shown time and position move there, onto the stub's path.
  const t = leg.t[Math.floor(leg.t.length / 2)] + 30;
  await page.getByLabel("Flight history time in UTC").fill(String(t));
  await page.locator(`#timeline[data-at="${t}"]`).waitFor();
  assert.equal(await timeline.getAttribute("data-phase"), "leg");
  const shown = (await page.locator("#scrub-time").textContent()).trim();
  assert.equal(shown, `${utc(t)} UTC`);
  assert.notEqual(shown, liveTime);
  const at = {
    lat: Number(await timeline.getAttribute("data-lat")),
    lon: Number(await timeline.getAttribute("data-lon")),
  };
  const off = metres(at, traced.at(t));
  assert.ok(off < 2000, `scrubbed position ${off.toFixed(0)} m off the path`);
  const moved = metres(at, { lat: liveLat, lon: liveLon });
  // The live end is about half the leg (30 min at 250 m/s) further on.
  assert.ok(moved > 100_000, `scrubbing moved only ${moved.toFixed(0)} m`);
  assert.ok(await page.locator("#to-live").isVisible());
  assert.equal(await page.locator("#live").count(), 0);
  step(
    `scrubbed to ${shown}: ${(moved / 1000).toFixed(0)} km back, ` +
      `${off.toFixed(0)} m from the stub's path`,
  );

  // Back to live: the panel, the path and the bar go, and LIVE returns.
  await page.locator("#back-live").click();
  await page.locator("#flight").waitFor({ state: "detached" });
  await page.locator("#map:not([data-trace-legs])").waitFor();
  assert.equal(await page.locator("#timeline").count(), 0);
  assert.equal(
    (await page.locator("#live").textContent()).trim(),
    `LIVE · ~${DELAY_S}s`,
  );
  assert.doesNotMatch(await attribution.textContent(), /ADSB/);
  await page.locator("#track").waitFor();
  step("back to live: LIVE badge, no path, View flight history again");
}

/**
 * B-1: a page opened after the server sat idle gets live aircraft on its
 * own. Its first /live response holds the data its own request made the
 * server fetch, not the snapshot from before the idle time; the loading
 * overlay shows, then closes by itself. No input at all.
 */
async function checkReturningViewer(browser, url, errors) {
  const { page, blocked } = await testPage(browser, url);
  page.on("pageerror", (error) => errors.push(error.message));
  // Records whether the overlay was ever in the page, however briefly.
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.getElementById("live-loading"))
        globalThis.sawLiveLoading = true;
    }).observe(document, { childList: true, subtree: true });
  });
  const bodies = [];
  page.on("response", async (r) => {
    if (!r.url().includes("/api/v1/live") || r.status() !== 200) return;
    const body = await r.json().catch(() => null);
    if (body) bodies.push(body);
  });
  const openedAt = Date.now();
  await page.goto(`${url}?source=live&delay=${DELAY_S}&probe`);
  await page.waitForFunction(
    (n) =>
      globalThis.skyKarenProbe.flights().filter((f) => (f.opacity ?? 1) > 0)
        .length >= n,
    4,
    { timeout: POLL_S * 1000 },
  );
  await page
    .locator("#live-loading")
    .waitFor({ state: "detached", timeout: POLL_S * 1000 });
  const shownS = (Date.now() - openedAt) / 1000;
  assert.ok(bodies.length, "no 200 /live response");
  const first = bodies[0];
  const ageS = first.server_time - Math.max(...first.upd.t);
  assert.equal(
    first.status,
    "ok",
    `the first response after idle says ${first.status}, data ${ageS.toFixed(0)} s old`,
  );
  assert.ok(
    ageS <= POLL_S,
    `the first response after idle has data ${ageS.toFixed(0)} s old`,
  );
  assert.ok(
    await page.evaluate(() => globalThis.sawLiveLoading === true),
    "the loading overlay never showed",
  );
  assert.deepEqual(blocked, [], "requests that left the preview server");
  await page.close();
  step(
    `after idle: first /live data ${ageS.toFixed(1)} s old, status ok; ` +
      `aircraft drawn and overlay closed ${shownS.toFixed(1)} s after open`,
  );
}

/**
 * F-18: the airport board costs no upstream request. While it is open, also
 * through airport switches and refreshes, OpenSky only gets the overview's
 * whole-world polls at their planned interval, and ADSB.lol gets nothing.
 */
async function checkAirportBoard(browser, url, errors) {
  const { page, blocked } = await testPage(browser, url);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${url}?source=live&delay=${DELAY_S}&probe`);
  await page.waitForFunction(() =>
    globalThis.skyKarenProbe.flights().some((f) => (f.opacity ?? 1) > 0),
  );
  const openedAt = Date.now();
  const adsbBefore = adsb.requests.length;
  await page.getByRole("button", { name: /^Airport board/ }).click();
  const board = page.getByRole("dialog", { name: "Airport board" });
  const row = board.locator('[data-icao24="a4d849"]'); // AAL100, JFK → LHR
  for (const code of ["FRA", "JFK", "LHR", "FRA", "LHR"]) {
    await board.getByRole("combobox").fill(code);
    await board.getByRole("combobox").press("Enter");
    await board.locator("h1 b", { hasText: code }).waitFor();
    if (code === "LHR") await row.waitFor();
    await sleep(2500);
    if (code !== "LHR") assert.equal(await row.count(), 0, code);
  }
  assert.match(await row.innerText(), /AAL100[^]*est\. \d\d:\d\d UTC[^]*JFK/);
  const seconds = (Date.now() - openedAt) / 1000;
  const polls = stub.requests.filter(
    (r) => r.kind === "states" && r.at > openedAt,
  );
  assert.ok(
    polls.length >= 2,
    `only ${polls.length} polls with the board open`,
  );
  assert.ok(
    polls.length <= Math.ceil(seconds / POLL_S) + 1,
    `${polls.length} polls in ${seconds.toFixed(0)} s`,
  );
  assert.deepEqual(
    polls.map((r) => r.path).filter((path) => path.includes("lamin")),
    [],
    "the board made the server poll an area",
  );
  assert.equal(adsb.requests.length, adsbBefore, "ADSB.lol requests");
  await row.click();
  await board.waitFor({ state: "detached" });
  await page.locator("h2", { hasText: "AAL100" }).waitFor();
  assert.deepEqual(blocked, [], "requests that left the preview server");
  await page.close();
  step(
    `airport board: 5 airports in ${seconds.toFixed(0)} s, ${polls.length} ` +
      "whole-world polls, no area poll, no ADSB.lol request; a row selects",
  );
}

/** The limiter's counts from /status. */
async function rateLimits(api) {
  return (await (await fetch(`${api}/api/v1/status`)).json()).rate_limit;
}

/**
 * Brisk normal use on a desktop and a phone at the same time, behind one
 * address: each selects an aircraft every second and drags the globe between
 * selections. The server's default limits must refuse nothing.
 */
async function checkNormalUse(browser, url, api, errors) {
  const before = await rateLimits(api);
  const answers = [];
  await Promise.all(
    [{}, { viewport: { width: 390, height: 844 }, hasTouch: true }].map(
      async (options) => {
        const { page } = await testPage(browser, url, options);
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("response", (r) => {
          if (r.url().includes("/api/v1/")) answers.push(r.status());
        });
        await page.goto(`${url}?source=live&delay=${DELAY_S}&probe`);
        await page.waitForFunction(() =>
          globalThis.skyKarenProbe.flights().some((f) => (f.opacity ?? 1) > 0),
        );
        const { width, height } = page.viewportSize();
        for (let i = 0; i < 12; i++) {
          const callsign = ["AAL100", "DLH4AB", "RYR12KP"][i % 3];
          await page.locator("input[placeholder]").fill(callsign);
          await page
            .locator("#results button", { hasText: callsign })
            .first()
            .click();
          await page.mouse.move(width / 2, height / 2);
          await page.mouse.down();
          await page.mouse.move(width / 2 + 60, height / 2 + 20, { steps: 3 });
          await page.mouse.up();
          await sleep(1000);
        }
        await page.close();
      },
    ),
  );
  const after = await rateLimits(api);
  assert.ok(answers.length > 12, `only ${answers.length} requests`);
  assert.deepEqual(
    answers.filter((status) => status === 429),
    [],
    "normal use was refused",
  );
  assert.equal(after.throttled_client, 0);
  assert.equal(after.throttled_total, 0);
  step(
    `normal use, desktop and phone: ${answers.length} requests, ` +
      `${after.allowed - before.allowed} counted, none refused`,
  );
}

/**
 * A flood of lookups, each for another aircraft: most get 429 with
 * Retry-After, and ADSB.lol sees no more than the admitted ones.
 */
async function checkFlood(api) {
  const upstream = adsb.requests.length;
  const startedAt = Date.now();
  const answers = await Promise.all(
    Array.from({ length: 300 }, (_, i) =>
      fetch(`${api}/api/v1/aircraft/${(0xb00000 + i).toString(16)}/trace`).then(
        async (r) => ({
          status: r.status,
          retryAfter: Number(r.headers.get("retry-after")),
          body: await r.json().catch(() => null),
        }),
      ),
    ),
  );
  const refused = answers.filter((a) => a.status === 429);
  const admitted = answers.length - refused.length;
  // The default lookup limit: a burst of 60, then one per second.
  const limit = 60 + Math.ceil((Date.now() - startedAt) / 1000);
  assert.ok(admitted <= limit, `${admitted} admitted, limit ${limit}`);
  for (const { retryAfter, body } of refused) {
    assert.ok(retryAfter >= 1, `Retry-After ${retryAfter}`);
    assert.equal(body.error.code, "rate_limited");
  }
  const asked = adsb.requests.length - upstream;
  assert.ok(asked <= admitted, `${asked} upstream for ${admitted} admitted`);
  assert.ok((await rateLimits(api)).throttled_client >= refused.length);
  step(
    `flood: ${answers.length} lookups, ${admitted} admitted, ` +
      `${refused.length} got 429, ${asked} ADSB.lol requests`,
  );
}

const stub = await startOpenSkyStub();
const adsb = await startAdsbLolStub();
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
  server = startServer(binary, port, stub.url, adsb.url, log);
  await waitForStatus(api, server);
  step(
    `server on ${api}, OpenSky stub on ${stub.url}, ADSB.lol stub on ${adsb.url}`,
  );

  // No viewer, no polls: /status does not count as a viewer.
  await sleep(3000);
  await fetch(`${api}/api/v1/status`);
  assert.deepEqual(statesAt(), [], "the server polled before any viewer");

  site = await preview({
    logLevel: "warn",
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": api } },
  });
  const url = site.resolvedUrls.local[0];
  browser = await launchBrowser();
  // No request leaves the preview server: the map style is stubbed, and
  // anything else is aborted and listed in `blocked`.
  const { page, blocked } = await testPage(browser, url);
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
  const traceAnswer = page.waitForResponse((r) =>
    r.url().endsWith(`/api/v1/aircraft/${TRACED}/trace`),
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

  await checkFlightMode(page, traceAnswer);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, [], "requests that left the preview server");

  await checkAirportRegion(page);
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

  await checkReturningViewer(browser, url, errors);
  assert.deepEqual(errors, []);

  await checkAirportBoard(browser, url, errors);
  assert.deepEqual(errors, []);

  const other = [...stub.requests, ...adsb.requests].filter(
    (r) => r.kind === "other",
  );
  assert.deepEqual(other, [], "unexpected upstream requests");
  const traces = adsb.requests.filter((r) => r.kind === "trace");
  assert.deepEqual(
    traces.map((r) => r.path),
    [`/1/trace/full/${TRACED}`],
    "ADSB.lol trace requests",
  );
  const routesets = adsb.requests.filter((r) => r.kind === "routeset").length;
  step(
    `ADSB.lol stub: 1 trace request, ${routesets} routeset lookups (no route)`,
  );

  await checkNormalUse(browser, url, api, errors);
  assert.deepEqual(errors, []);
  await checkFlood(api);
  console.log("e2e: passed");
} catch (error) {
  console.error("e2e: FAILED. /api/v1/live responses:\n" + liveLog.join("\n"));
  console.error(
    "e2e: stub requests:\n" +
      [...stub.requests, ...adsb.requests]
        .sort((a, b) => a.at - b.at)
        .map((r) => `${r.at} ${r.kind} ${r.path}`)
        .join("\n"),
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
  await adsb.close();
}
