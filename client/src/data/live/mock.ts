// DEV ONLY. A fake /api/v1/live server inside the page, for ?source=mock-live.
// It replays the contract fixtures (contracts/fixtures/v1) in a loop with
// advancing time, so the whole live path (ApiClient, poller, delta merging,
// motion model) runs without a server. Aircraft fly on from their fixture
// position along their fixture track and speed.
import type { Fetch } from "../../api/client.ts";
import type { LiveMeta, LiveResponse } from "../../api/types.ts";
import {
  fromLatLon,
  greatCircle,
  toLatLon,
  track,
  velocity,
} from "../../motion/geo.ts";
import full from "../../../../contracts/fixtures/v1/live-full.json";
import delta from "../../../../contracts/fixtures/v1/live-delta.json";
import degraded from "../../../../contracts/fixtures/v1/live-degraded.json";
import stale from "../../../../contracts/fixtures/v1/live-stale.json";
import badRequest from "../../../../contracts/fixtures/v1/error-bad_request.json";
import notFound from "../../../../contracts/fixtures/v1/error-not_found.json";
import upstream from "../../../../contracts/fixtures/v1/error-upstream_unavailable.json";
import followed from "../../../../contracts/fixtures/v1/followed.json";
import aircraft from "../../../../contracts/fixtures/v1/aircraft.json";
import aircraftNoRoute from "../../../../contracts/fixtures/v1/aircraft-no-route.json";
import trace from "../../../../contracts/fixtures/v1/trace.json";
import { readRows, type LiveRow } from "./store.ts";

/** Steps in one loop of the script. */
export const MOCK_CYCLE = 8;
/** The server keeps deltas for this many epochs (see the contract). */
const MAX_DELTA_EPOCHS = 12;
const ALLOWED = ["bbox", "since", "sel"];

interface Plane {
  row: LiveRow;
  /** Seconds between the snapshot and the position time, from the fixture. */
  ageS: number;
  meta: LiveMeta;
}

function planes(): Plane[] {
  const out = new Map<string, Plane>();
  for (const fixture of [full, delta] as LiveResponse[]) {
    const meta = fixture.meta as Record<string, LiveMeta>;
    for (const row of readRows(fixture.upd)) {
      if (out.has(row.id)) continue;
      out.set(row.id, {
        row,
        ageS: Math.max(0, Math.round(fixture.server_time - row.t)),
        meta: meta[row.id] ?? { type: null, from: null, to: null },
      });
    }
  }
  return [...out.values()];
}

const PLANES = planes();
const [FIRST, , , LATE] = PLANES.map((p) => p.row.id);
const LEAVER = PLANES[1].row.id;

/**
 * Which aircraft step s of the loop holds. The fourth aircraft (from the delta
 * fixture) joins at step 2; the second leaves at step 4 and returns at step 7.
 */
export function presentAt(step: number): string[] {
  const s = ((step % MOCK_CYCLE) + MOCK_CYCLE) % MOCK_CYCLE;
  return PLANES.map((p) => p.row.id).filter(
    (id) => (id !== LATE || s >= 2) && (id !== LEAVER || s < 4 || s >= 7),
  );
}

/** The server status of step s: degraded and stale once per loop, from those fixtures. */
export function statusAt(step: number): LiveResponse["status"] {
  const s = step % MOCK_CYCLE;
  return s === 5
    ? (degraded.status as LiveResponse["status"])
    : s === 6
      ? (stale.status as LiveResponse["status"])
      : "ok";
}

/** The row of a plane in the snapshot made at time snapS (client seconds). */
function rowAt(p: Plane, snapS: number, startS: number): LiveRow {
  const t = Math.floor(snapS) - p.ageS;
  const dt = t - (startS - p.ageS);
  const { row } = p;
  if (!row.gs || row.trk === null) return { ...row, t };
  const pos = fromLatLon(row.lat, row.lon);
  const moved = greatCircle(pos, velocity(pos, row.gs, row.trk), dt);
  const [lat, lon] = toLatLon(moved.pos);
  const climb = row.vr ?? 0;
  const alt =
    row.alt === null
      ? null
      : Math.min(12500, Math.max(0, row.alt + climb * dt));
  return {
    ...row,
    t,
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
    alt,
    trk: Math.round(track(moved.pos, moved.vel) * 10) / 10,
    vr: alt !== null && alt > 0 && alt < 12500 ? row.vr : 0,
  };
}

function columns(rows: LiveRow[]): LiveResponse["upd"] {
  return {
    id: rows.map((r) => r.id),
    cs: rows.map((r) => r.cs),
    t: rows.map((r) => r.t),
    lat: rows.map((r) => r.lat),
    lon: rows.map((r) => r.lon),
    alt: rows.map((r) => r.alt),
    gs: rows.map((r) => r.gs),
    trk: rows.map((r) => r.trk),
    vr: rows.map((r) => r.vr),
    gnd: rows.map((r) => (r.gnd ? 1 : 0)),
    src: rows.map((r) => r.src as 0 | 1 | 2 | 3),
    sq: rows.map((r) => r.sq),
    stale: rows.map((r) => (r.stale ? 1 : 0)),
  };
}

const json = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** Aircraft details the mock knows; every other address is a 404. */
const AIRCRAFT: Record<string, unknown> = {
  [aircraft.icao24]: aircraft,
  [aircraftNoRoute.icao24]: aircraftNoRoute,
};

/** GET .../aircraft/{icao24} from the contract fixtures. */
function aircraftResponse(icao24: string): Response {
  if (!/^[0-9a-f]{6}$/.test(icao24))
    return json(
      { error: { ...badRequest.error, message: `invalid icao24: ${icao24}` } },
      400,
    );
  const body = AIRCRAFT[icao24];
  if (body) return json(body, 200, { "Cache-Control": "max-age=600" });
  return json(
    {
      error: {
        ...notFound.error,
        message: `no aircraft with icao24 ${icao24}`,
      },
    },
    404,
  );
}

/** GET .../followed from the contract fixture, whatever step the script is at. */
function followedResponse(u: URL): Response {
  const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean);
  if (!ids.length) return new Response(null, { status: 204 });
  const upd = Object.fromEntries(
    Object.entries(followed.upd).map(([name, column]) => [
      name,
      (column as unknown[]).filter((_, i) =>
        ids.includes(followed.upd.id[i] as string),
      ),
    ]),
  );
  return json({ ...followed, upd }, 200, { "Cache-Control": "no-store" });
}

/** Traces the mock knows; every other address is a 404. */
const TRACES: Record<string, unknown> = { [trace.icao24]: trace };

/** GET .../aircraft/{icao24}/trace from the trace fixture, or a 503 when `down`. */
function traceResponse(icao24: string, down: boolean): Response {
  if (down) return json(upstream, 503, { "Retry-After": "60" });
  const body = TRACES[icao24];
  if (body) return json(body, 200, { "Cache-Control": "max-age=300" });
  return json(
    {
      error: {
        ...notFound.error,
        message: `no stored positions for icao24 ${icao24}`,
      },
    },
    404,
  );
}

/**
 * A fetch function that answers GET .../live like the server would,
 * GET .../aircraft/{icao24} from the aircraft fixtures and
 * GET .../aircraft/{icao24}/trace from the trace fixture. A new
 * snapshot (epoch) starts every pollS seconds of `now`.
 *
 * By default the script (which aircraft are present, and the feed status)
 * advances one step per snapshot. With `script`, the step comes from that
 * function instead: positions still advance with `now`, but the script only
 * changes when the caller changes it. Browser tests use this to hold or
 * advance the script explicitly (?mockStep=N, see select.ts).
 */
export function mockLiveFetch(
  options: {
    pollS?: number;
    now?: () => number;
    script?: () => number;
    /** Answer every trace request with 503 upstream_unavailable. */
    traceDown?: boolean;
    /** Called on every trace request. */
    onTrace?: () => void;
  } = {},
): Fetch {
  const pollS = options.pollS ?? full.next_poll_s;
  const now = options.now ?? (() => Date.now() / 1000);
  const startS = now();
  /** The script step of each epoch served, for deltas. */
  const served = new Map<number, number>();
  return async (url, init) => {
    const u = new URL(url, "http://mock.invalid");
    const history = /\/aircraft\/([^/]+)\/trace$/.exec(u.pathname);
    if (history) {
      options.onTrace?.();
      return traceResponse(decodeURIComponent(history[1]), !!options.traceDown);
    }
    const lookup = /\/aircraft\/([^/]+)$/.exec(u.pathname);
    if (lookup) return aircraftResponse(decodeURIComponent(lookup[1]));
    if (u.pathname.endsWith("/followed")) return followedResponse(u);
    const unknown = [...u.searchParams.keys()].find(
      (k) => !ALLOWED.includes(k),
    );
    if (!u.pathname.endsWith("/live") || unknown !== undefined)
      return json(
        {
          error: {
            ...badRequest.error,
            message: `unknown query parameter: ${unknown ?? u.pathname}`,
          },
        },
        400,
      );
    const nowS = now();
    const tick = Math.max(0, Math.floor((nowS - startS) / pollS));
    const step = options.script ? Math.max(0, options.script()) : tick;
    // Both counts only grow, so each epoch names one state. A script change
    // starts a new epoch even within a tick.
    const epoch = full.epoch + (options.script ? tick + step : tick);
    served.set(epoch, step);
    const etag = `"mock-${epoch}"`;
    const headers = new Headers(init?.headers);
    if (headers.get("If-None-Match") === etag)
      return new Response(null, { status: 304, headers: { ETag: etag } });
    const sinceRaw = u.searchParams.get("since");
    const since = sinceRaw === null ? null : Number(sinceRaw);
    const isFull =
      since === null ||
      since > epoch ||
      epoch - since > MAX_DELTA_EPOCHS ||
      !served.has(since);
    const present = presentAt(step);
    const before = isFull ? [] : presentAt(served.get(since!)!);
    const snapS = startS + tick * pollS;
    const byId = new Map(PLANES.map((p) => [p.row.id, p]));
    const rows =
      !isFull && since === epoch
        ? []
        : present.map((id) => rowAt(byId.get(id)!, snapS, startS));
    const meta: Record<string, LiveMeta> = {};
    for (const id of present)
      if (isFull || !before.includes(id)) meta[id] = byId.get(id)!.meta;
    const body: LiveResponse = {
      v: 1,
      epoch,
      full: isFull,
      server_time: Math.round(nowS * 10) / 10,
      next_poll_s: pollS,
      status: statusAt(step),
      tier: full.tier as LiveResponse["tier"],
      attribution: full.attribution,
      upd: columns(rows),
      meta,
      rm: isFull ? [] : before.filter((id) => !present.includes(id)),
    };
    return json(body, 200, { ETag: etag, "Cache-Control": "no-cache" });
  };
}

/** The address of an aircraft that every step holds, for tests. */
export const MOCK_ALWAYS = FIRST;
