// The benchmark's /api/v1 inside the page: answers GET .../live with the
// first N aircraft of a SyntheticFleet, like the server would, so the real
// live path (ApiClient, poller, store, motion model, scene) runs with no
// network. A snapshot is taken every pollS seconds; each aircraft's report
// advances like a real feed's, so the motion model keeps switching segments.
// The feed ignores `bbox`: every phase draws the whole fleet, so phases and
// runs carry the same load. Aircraft details and traces are 404s.
import type { Fetch } from "../api/client.ts";
import type { LiveMeta, LiveResponse } from "../api/types.ts";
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
    if (!path.endsWith("/live")) return notFound(path);
    return this.live(new URL(url, "http://bench.invalid"), init);
  };

  private live(u: URL, init: RequestInit | undefined): Response {
    const nowS = this.now();
    const snapshot = Math.max(0, Math.floor((nowS - this.startS) / this.pollS));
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
