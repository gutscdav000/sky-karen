// The benchmark's /api/v1 inside the page: answers GET .../live with the
// first N aircraft of a SyntheticFleet, like the server would, so the real
// live path (ApiClient, poller, store, motion model, scene) runs with no
// network. A snapshot is taken every pollS seconds; each aircraft's report
// advances like a real feed's, so the motion model keeps switching segments.
// GET .../stats answers with made-up statistics that change per snapshot.
// The feed ignores `bbox`: every phase draws the whole fleet, so phases and
// runs carry the same load. Aircraft details and traces are 404s.
import type { Fetch } from "../api/client.ts";
import type { LiveMeta, LiveResponse, StatsResponse } from "../api/types.ts";
import { CATEGORIES } from "../domain/category.ts";
import {
  ALTITUDE_BANDS,
  SPEED_BANDS,
} from "../features/flight-filter/filter.ts";
import { SyntheticFleet } from "./fleet.ts";

const FIRST_EPOCH = 1000;

const json = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const notFound = (what: string) =>
  json({ error: { code: "not_found", message: `benchmark: no ${what}` } }, 404);

export class BenchFeed {
  private readonly fleet: SyntheticFleet;
  private readonly startS: number;
  private size = 0;
  /** The fleet size of each epoch served, to answer `since` with a delta. */
  private readonly served = new Map<number, number>();

  constructor(
    seed: number,
    readonly pollS: number,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {
    this.fleet = new SyntheticFleet(seed);
    this.startS = Math.floor(now());
  }

  /** Serve the first `n` aircraft from the next request on. */
  setFleet(n: number): void {
    this.size = n;
  }

  /** The address of the aircraft the chase phase follows. */
  get chaseId(): string {
    return this.fleet.id(0);
  }

  readonly fetch: Fetch = async (url, init) => {
    const path = new URL(url, "http://bench.invalid").pathname;
    if (/\/aircraft\/[^/]+\/trace$/.test(path)) return notFound("trace");
    if (/\/aircraft\/[^/]+$/.test(path)) return notFound("details");
    if (path.endsWith("/stats")) return this.stats(init);
    if (!path.endsWith("/live")) return notFound(path);
    return this.live(new URL(url, "http://bench.invalid"), init);
  };

  /** The number of the newest snapshot. */
  private snapshotAt(nowS: number): number {
    return Math.max(0, Math.floor((nowS - this.startS) / this.pollS));
  }

  /** As many rows as the server sends, with new counts per snapshot. */
  private stats(init: RequestInit | undefined): Response {
    const nowS = this.now();
    const snapshot = this.snapshotAt(nowS);
    const total = this.size;
    const etag = `"bench-stats-${snapshot}-${total}"`;
    if (new Headers(init?.headers).get("If-None-Match") === etag)
      return new Response(null, { status: 304, headers: { ETag: etag } });
    const known = { known: total, unknown: 0 };
    const rows = <T>(n: number, row: (i: number, count: number) => T) =>
      Array.from({ length: n }, (_, i) =>
        row(i, Math.floor(total / (i + 2 + (snapshot % 3)))),
      );
    const bands = (list: readonly { id: string }[]) =>
      rows(list.length, (i, count) => ({ id: list[i].id, count })).filter(
        ({ id }) => id !== "unknown",
      );
    const codes = (prefix: string, n = 10) =>
      rows(n, (i, count) => ({ code: `${prefix}${i}`, name: null, count }));
    const aircraft = (n: number) =>
      rows(Math.min(n, total), (i) => {
        const r = this.fleet.report(i, 0);
        return {
          icao24: this.fleet.id(i),
          callsign: this.fleet.callsign(i),
          type: this.fleet.type(i),
          lat: r.lat,
          lon: r.lon,
          alt: 12_000 - i - (snapshot % 100),
          gs: 260 - i - (snapshot % 10),
          squawk: "7700",
        };
      });
    const body = {
      v: 1,
      epoch: FIRST_EPOCH + snapshot,
      server_time: Math.round(nowS * 10) / 10,
      snapshot_time: this.startS + snapshot * this.pollS,
      status: "ok",
      attribution: ["Synthetic benchmark feed"],
      aircraft: {
        total,
        airborne: total,
        on_ground: 0,
        ground_unknown: 0,
        stale: 0,
        without_position: 0,
      },
      categories: rows(CATEGORIES.length, (i, count) => ({
        id: CATEGORIES[i].id,
        count,
      })),
      operators: { ...known, top: codes("OP") },
      types: { ...known, top: codes("T"), military: codes("M", 5) },
      altitude: { ...known, bands: bands(ALTITUDE_BANDS) },
      speed: { ...known, bands: bands(SPEED_BANDS) },
      countries: {
        ...known,
        top: rows(10, (i, count) => ({ name: `Country ${i}`, count })),
      },
      highest: aircraft(5),
      fastest: aircraft(5),
      emergencies: { ...known, count: 20, aircraft: aircraft(20) },
    } as StatsResponse;
    return json(body, 200, { ETag: etag, "Cache-Control": "no-cache" });
  }

  private live(u: URL, init: RequestInit | undefined): Response {
    const nowS = this.now();
    const snapshot = this.snapshotAt(nowS);
    const epoch = FIRST_EPOCH + snapshot;
    const n = this.size;
    const etag = `"bench-${epoch}-${n}"`;
    if (new Headers(init?.headers).get("If-None-Match") === etag)
      return new Response(null, { status: 304, headers: { ETag: etag } });
    const sinceRaw = u.searchParams.get("since");
    const since = sinceRaw === null ? undefined : Number(sinceRaw);
    const full =
      since === undefined ||
      since > epoch ||
      this.served.get(since) !== n ||
      since < FIRST_EPOCH;
    this.served.set(epoch, n);
    const fleet = this.fleet;
    const ids: string[] = [],
      cs: string[] = [],
      t: number[] = [],
      lat: number[] = [],
      lon: number[] = [],
      alt: (number | null)[] = [],
      gs: number[] = [],
      trk: number[] = [],
      vr: number[] = [],
      gnd: (0 | 1)[] = [];
    const meta: Record<string, LiveMeta> = {};
    for (let i = 0; i < n; i++) {
      const at = fleet.reportTime(i, snapshot, this.pollS);
      // A delta holds the aircraft with a report newer than `since`.
      if (!full) {
        const before = fleet.reportTime(i, since! - FIRST_EPOCH, this.pollS);
        if (before === at) continue;
      }
      const r = fleet.report(i, at);
      const id = fleet.id(i);
      ids.push(id);
      cs.push(fleet.callsign(i));
      t.push(this.startS + r.t);
      lat.push(r.lat);
      lon.push(r.lon);
      alt.push(r.alt);
      gs.push(r.gs);
      trk.push(r.trk);
      vr.push(r.vr);
      gnd.push(r.gnd ? 1 : 0);
      if (full) meta[id] = { type: fleet.type(i), from: null, to: null };
    }
    const body: LiveResponse = {
      v: 1,
      epoch,
      full,
      server_time: Math.round(nowS * 10) / 10,
      next_poll_s: this.pollS,
      status: "ok",
      tier: "full",
      attribution: ["Synthetic benchmark feed"],
      upd: {
        id: ids,
        cs,
        t,
        lat,
        lon,
        alt,
        gs,
        trk,
        vr,
        gnd,
        src: ids.map(() => 0),
        stale: ids.map(() => 0),
      },
      meta,
      rm: [],
    };
    return json(body, 200, { ETag: etag, "Cache-Control": "no-cache" });
  }
}
