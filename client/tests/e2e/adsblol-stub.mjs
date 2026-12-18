// A local stand-in for ADSB.lol, for the end-to-end check. It spends no
// quota: it answers the trace request (`GET /1/trace/full/{hex}`) for one
// aircraft of the OpenSky stub and the free route lookup
// (`POST /api/0/routeset`, which knows no routes), and it records every
// request so the check can tell what the server asked.
//
// The trace is built when it is asked for, relative to the wall clock: an
// earlier finished leg, then the current leg, which follows the OpenSky
// stub's path for the same aircraft up to about 20 s ago. The server reports
// that last leg as ongoing, and its end meets the live aircraft.
//
// Run it alone with `node tests/e2e/adsblol-stub.mjs [port]` (default 8091),
// then start the server with ADSB_LOL_API_BASE_URL=http://127.0.0.1:8091/.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { STUB_AIRCRAFT } from "./opensky-stub.mjs";

/** The aircraft with a trace: AAL100 over the Atlantic. */
export const TRACED = "a4d849";
/** Seconds between reports in the current leg. */
export const LEG_STEP_S = 60;
/** How far back the current leg starts, seconds. */
const LEG_SPAN_S = 3600;
/** How old the newest report is, seconds. */
const NEWEST_AGE_S = 20;

const FEET_PER_METRE = 1 / 0.3048;
const KNOTS_PER_MPS = 3600 / 1852;
/** readsb's flag on the first point of a new leg. */
const NEW_LEG = 2;

/**
 * The points of the trace at `now` (Unix seconds), in readsb's units:
 * `{ t, lat, lon, altFt, gsKt, track, newLeg }`; `altFt` is "ground" on the
 * ground.
 */
export function tracePoints(now) {
  const aircraft = STUB_AIRCRAFT.find((a) => a.icao24 === TRACED);
  const points = [];
  // An earlier flight, about 20 hours ago: an approach that ends on the
  // ground at JFK.
  const first = now - 20 * 3600;
  const approach = [
    [41.6, -71.2, 12_000, 300, 245],
    [41.2, -72.2, 9_000, 280, 245],
    [40.9, -73.0, 5_000, 230, 250],
    [40.7, -73.6, 1_500, 160, 250],
    [40.64, -73.78, "ground", 20, 250],
  ];
  approach.forEach(([lat, lon, altFt, gsKt, track], i) =>
    points.push({ t: first + i * 300, lat, lon, altFt, gsKt, track }),
  );
  // The current flight, along the OpenSky stub's path.
  const start = Math.floor(now - LEG_SPAN_S);
  for (let t = start; t <= now - NEWEST_AGE_S; t += LEG_STEP_S) {
    const p = aircraft.at(t);
    points.push({
      t,
      lat: p.lat,
      lon: p.lon,
      altFt: p.onGround ? "ground" : Math.round(p.alt * FEET_PER_METRE),
      gsKt: p.speed * KNOTS_PER_MPS,
      track: p.track,
      newLeg: t === start,
    });
  }
  return points;
}

/** The trace JSON readsb writes, as ADSB.lol serves it. */
function traceBody(now) {
  const points = tracePoints(now);
  const base = points[0].t;
  return {
    icao: TRACED,
    r: "N401AN",
    t: "B772",
    dbFlags: 0,
    desc: "BOEING 777-200",
    ownOp: "Fictional",
    year: "2000",
    version: "e2e stub",
    timestamp: base,
    trace: points.map((p) => [
      Number((p.t - base).toFixed(1)),
      Number(p.lat.toFixed(6)),
      Number(p.lon.toFixed(6)),
      p.altFt,
      Number(p.gsKt.toFixed(1)),
      Number(p.track.toFixed(2)),
      p.newLeg ? NEW_LEG : 0,
      0,
      null,
      "adsb_icao",
      null,
      null,
      null,
      null,
    ]),
  };
}

/**
 * Starts the stub on 127.0.0.1. `requests` lists every request in order:
 * `{ at, kind, path }`, `at` in Unix milliseconds, `kind` one of `trace`
 * (any aircraft), `routeset` or `other`.
 */
export async function startAdsbLolStub(port = 0) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const record = (kind) =>
      requests.push({ at: Date.now(), kind, path: req.url });
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    req.resume();
    const trace = url.pathname.match(
      /^\/1\/trace\/(full|recent)\/([0-9a-f]{6})$/,
    );
    if (req.method === "GET" && trace) {
      record("trace");
      if (trace[2] !== TRACED) return json(404, { error: "no trace" });
      return json(200, traceBody(Math.floor(Date.now() / 1000)));
    }
    if (req.method === "POST" && url.pathname === "/api/0/routeset") {
      record("routeset");
      return json(200, []);
    }
    record("other");
    json(404, { error: "not found in the ADSB.lol stub" });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address();
  return {
    url: `http://127.0.0.1:${bound}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const stub = await startAdsbLolStub(Number(process.argv[2] ?? 8091));
  console.log(`ADSB.lol stub on ${stub.url}/ (trace of ${TRACED} only)`);
}
