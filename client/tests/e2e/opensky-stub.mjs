// A local stand-in for OpenSky Network, for the end-to-end check. It spends
// no credits: it answers the OAuth token request and GET /api/states/all with
// a few fictional aircraft whose positions follow the wall clock, and it
// records every request so the check can tell when the server polled.
//
// Run it alone with `node tests/e2e/opensky-stub.mjs [port]` (default 8090),
// then start the server with
//   OPENSKY_API_BASE_URL=http://127.0.0.1:8090/api/
//   OPENSKY_TOKEN_URL=http://127.0.0.1:8090/token
// and any non-empty OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET.
import http from "node:http";
import { pathToFileURL } from "node:url";

const EARTH_M = 6_371_000;
const DEG = Math.PI / 180;
/** Straight paths start at their given point when the stub loads. */
const T0 = Math.floor(Date.now() / 1000);

/**
 * The fictional aircraft. Each moves on its own path, a function of Unix
 * seconds. Speeds are m/s and tracks are degrees clockwise from north, as
 * OpenSky reports them.
 */
export const STUB_AIRCRAFT = [
  // Over the Atlantic on the great circle from JFK to LHR, where the
  // server's route check (300 km) accepts it. The server's enrichment
  // fixtures know this address (N401AN) and route AAL100 (JFK → LHR).
  straight("a4d849", "AAL100", 52.2, -41.3, 10_668, 250, 85),
  // Circles near Frankfurt: a constant-rate turn, radius 6 km.
  turning("3c6444", "DLH4AB", 50.0, 8.6, 6_000, 3_000, 140),
  straight("4ca1b2", "RYR12KP", 48.0, 2.0, 9_000, 220, 200),
  // Parked on the ground.
  straight("a1b2c3", "TST303", 40.6847, -74.1865, null, 0, 233),
];
/** The fastest ground speed above, m/s. */
export const STUB_MAX_SPEED_MPS = 250;
/** The turning aircraft. */
export const STUB_TURNING = "3c6444";

function straight(icao24, callsign, lat0, lon0, alt, speed, track) {
  return {
    icao24,
    callsign,
    speed,
    at(t) {
      const d = speed * (t - T0);
      const lat = lat0 + (d * Math.cos(track * DEG)) / EARTH_M / DEG;
      const lon =
        lon0 +
        (d * Math.sin(track * DEG)) / (EARTH_M * Math.cos(lat0 * DEG)) / DEG;
      return { lat, lon, alt, speed, track, onGround: alt === null };
    },
  };
}

function turning(icao24, callsign, latC, lonC, radius, alt, speed) {
  const rate = speed / radius; // rad/s, clockwise seen from above
  return {
    icao24,
    callsign,
    speed,
    at(t) {
      const angle = (rate * t) % (2 * Math.PI); // bearing from the centre
      const north = radius * Math.cos(angle);
      const east = radius * Math.sin(angle);
      const lat = latC + north / EARTH_M / DEG;
      const lon = lonC + east / (EARTH_M * Math.cos(latC * DEG)) / DEG;
      const track = (((angle / DEG + 90) % 360) + 360) % 360;
      return { lat, lon, alt, speed, track, onGround: false };
    },
  };
}

/** One /states/all row with `extended=1`, OpenSky's field order. */
function stateRow(aircraft, t) {
  const p = aircraft.at(t);
  return [
    aircraft.icao24,
    aircraft.callsign.padEnd(8),
    "Fictional",
    t, // time_position: whole seconds, like OpenSky
    t, // last_contact
    Number(p.lon.toFixed(4)),
    Number(p.lat.toFixed(4)),
    p.alt,
    p.onGround,
    p.speed,
    Number(p.track.toFixed(2)),
    0,
    null,
    p.alt,
    "1000",
    false,
    0,
    0,
  ];
}

function inBox(row, q) {
  const [lamin, lomin, lamax, lomax] = ["lamin", "lomin", "lamax", "lomax"].map(
    (k) => q.get(k),
  );
  if (lamin === null) return true;
  const lon = row[5];
  const lat = row[6];
  return lat >= +lamin && lat <= +lamax && lon >= +lomin && lon <= +lomax;
}

/**
 * Starts the stub on 127.0.0.1. `requests` lists every request in order:
 * `{ at, kind, path }`, `at` in Unix milliseconds, `kind` one of `token`,
 * `states`, `routeset` or `other`. The stub also stands in for ADSB.lol's
 * free route lookup (`POST /adsblol/api/0/routeset`) and knows no routes.
 */
export async function startOpenSkyStub(port = 0) {
  const requests = [];
  let credits = 4000;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const record = (kind) =>
      requests.push({ at: Date.now(), kind, path: req.url });
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && url.pathname === "/token") {
      record("token");
      req.resume();
      return json(200, {
        access_token: "e2e-stub-token",
        token_type: "Bearer",
        expires_in: 1800,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/states/all") {
      record("states");
      if (req.headers.authorization !== "Bearer e2e-stub-token")
        return json(401, { error: "unauthorized" });
      const t = Math.floor(Date.now() / 1000);
      const rows = STUB_AIRCRAFT.map((a) => stateRow(a, t)).filter((r) =>
        inBox(r, url.searchParams),
      );
      credits -= url.searchParams.has("lamin") ? 1 : 4;
      return json(
        200,
        { time: t, states: rows },
        { "x-rate-limit-remaining": String(Math.max(credits, 0)) },
      );
    }
    if (req.method === "POST" && url.pathname === "/adsblol/api/0/routeset") {
      record("routeset");
      req.resume();
      return json(200, []);
    }
    record("other");
    req.resume();
    json(404, { error: "not found in the OpenSky stub" });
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
  const stub = await startOpenSkyStub(Number(process.argv[2] ?? 8090));
  console.log(`OpenSky stub on ${stub.url} (token: /token, API: /api/)`);
}
