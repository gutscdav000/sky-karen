import type { Airport } from "../../domain/flight.ts";
import type {
  AircraftReport,
  FollowedResult,
  ReportStamp,
} from "../../domain/source.ts";
import { browserTimer, type Timer } from "../../data/live/poller.ts";
import type { Explorer } from "../../state/explorer.svelte.ts";
import { GAP_S, GroundDetector, type GroundEvent } from "./detector.ts";
import {
  FOLLOW_KEY,
  MAX_FOLLOWED,
  readFollowed,
  writeFollowed,
  type Followed,
  type FollowStorage,
} from "./list.ts";
import { FollowPoller } from "./poller.ts";

/** A takeoff or landing the user has not dismissed. */
export interface FollowAlert {
  id: number;
  kind: GroundEvent["kind"];
  icao24: string;
  callsign: string;
  t: number;
  airport?: Airport;
}

/** One line of the follow list. */
export interface FollowRow extends Followed {
  /**
   * `live`: in the live feed, so it can be selected. `away`: outside its
   * area, with a recent report. `unavailable`: no recent report.
   */
  state: "live" | "away" | "unavailable";
  /** The newest report, unless unavailable. */
  report?: AircraftReport;
}

/** The oldest alerts go when nobody dismisses them. */
const MAX_ALERTS = 20;

export function browserStorage(): FollowStorage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined; // Storage is blocked.
  }
}

/**
 * The follow list and the notifications of takeoffs and landings (F-21). It
 * reads the reports of the live feed; only for aircraft outside the feed's
 * area it asks the server, about every five minutes (`FollowPoller`).
 */
export class Follows {
  private list = $state.raw<readonly Followed[]>([]);
  /** The list with what is known about each aircraft now. */
  rows = $state.raw<readonly FollowRow[]>([]);
  /** Newest first. */
  alerts = $state.raw<readonly FollowAlert[]>([]);
  /** The list is open. */
  open = $state(false);
  private readonly detector = new GroundDetector();
  private readonly poller: FollowPoller;
  /** The newest report of each followed aircraft outside the feed's area. */
  private readonly away = new Map<string, AircraftReport>();
  private alertCount = 0;
  private readonly storage: FollowStorage | undefined;
  private readonly now: () => number;

  constructor(
    private readonly app: Explorer,
    ports: {
      storage?: FollowStorage;
      timer?: Timer;
      /** Client wall clock, seconds. */
      now?: () => number;
    } = {},
  ) {
    this.storage = ports.storage;
    this.now = ports.now ?? (() => Date.now() / 1000);
    this.poller = new FollowPoller({
      request: (ids) =>
        app.source.followed?.(ids) ??
        Promise.resolve({ kind: "unavailable" } as const),
      onFound: (result) => this.found(result),
      timer: ports.timer ?? browserTimer,
      now: this.now,
    });
    this.list = readFollowed(this.storage);
    this.rows = this.list.map((f) => ({ ...f, state: "unavailable" }));
  }

  /** Follow source updates until the returned function is called. */
  connect(): () => void {
    this.update();
    const stop = this.app.source.subscribe(() => this.update());
    return () => {
      stop();
      this.poller.stop();
    };
  }

  /** Another tab of this browser changed the list. */
  readonly stored = (e: Pick<StorageEvent, "key">): void => {
    // A null key: the storage was cleared.
    if (e.key !== null && e.key !== FOLLOW_KEY) return;
    this.list = readFollowed(this.storage);
    this.update();
  };

  /** The page is hidden or visible again; see `followVisibility`. */
  pause(): void {
    this.poller.pause();
  }
  resume(): void {
    this.poller.resume();
  }

  has(icao24: string): boolean {
    return this.list.some((f) => f.icao24 === icao24);
  }

  /** No room for another aircraft. */
  get full(): boolean {
    return this.list.length >= MAX_FOLLOWED;
  }

  /** Follows an aircraft, or stops. False if the list is full. */
  toggle(icao24: string, callsign: string): boolean {
    if (this.has(icao24))
      this.store(this.list.filter((f) => f.icao24 !== icao24));
    else if (this.full) return false;
    else this.store([...this.list, { icao24, callsign }]);
    this.update();
    return true;
  }

  private store(list: readonly Followed[]): void {
    this.list = list;
    writeFollowed(this.storage, list);
  }

  dismiss(id: number): void {
    this.alerts = this.alerts.filter((a) => a.id !== id);
  }

  dismissAll(): void {
    this.alerts = [];
  }

  /**
   * Selects the aircraft, even if a filter hides it. Outside the feed's area,
   * the camera goes to its last report first.
   */
  select(icao24: string): void {
    const row = this.rows.find((r) => r.icao24 === icao24);
    if (this.app.flights.some((f) => f.icao24 === icao24))
      this.app.reveal(icao24);
    else if (row?.report) this.app.seekOut(icao24, row.report);
    else return;
    // Compact screens: the details card takes the list's place.
    if (this.app.compact) this.open = false;
  }

  /** Reads the live feed again. No request, but the poller may plan one. */
  private update(): void {
    const { source } = this.app;
    const ids = this.list.map((f) => f.icao24);
    this.detector.keep(new Set(ids));
    for (const id of this.away.keys())
      if (!ids.includes(id)) this.away.delete(id);
    const stamp = source.reportStamp?.();
    const reports = ids.flatMap((id) => source.report?.(id) ?? []);
    if (stamp) {
      this.observe("live", stamp, reports);
      const inFeed = reports.map((r) => r.icao24);
      for (const id of inFeed) this.away.delete(id);
      this.poller.sync(
        inFeed,
        ids.filter((id) => !inFeed.includes(id)),
      );
    }
    this.refreshRows(reports);
  }

  private found(result: Extract<FollowedResult, { kind: "found" }>): void {
    const reports = result.reports.filter((r) => this.has(r.icao24));
    this.observe("followed", result, reports);
    for (const r of reports) this.away.set(r.icao24, r);
    this.update();
  }

  private observe(
    feed: string,
    { epoch, serverTime }: ReportStamp,
    reports: readonly AircraftReport[],
  ): void {
    this.detector.epoch(feed, epoch);
    for (const report of reports) {
      const event = this.detector.observe(report, serverTime);
      if (!event) continue;
      const callsign =
        event.callsign ?? this.entry(event.icao24)?.callsign ?? event.icao24;
      this.alerts = [
        { ...event, callsign, id: ++this.alertCount },
        ...this.alerts,
      ].slice(0, MAX_ALERTS);
    }
    const named = new Map(reports.map((r) => [r.icao24, r.callsign]));
    if (
      this.list.some((f) => (named.get(f.icao24) ?? f.callsign) !== f.callsign)
    )
      this.store(
        this.list.map((f) => ({
          ...f,
          callsign: named.get(f.icao24) ?? f.callsign,
        })),
      );
  }

  private entry(icao24: string): Followed | undefined {
    return this.list.find((f) => f.icao24 === icao24);
  }

  private refreshRows(inFeed: readonly AircraftReport[]): void {
    // Nobody follows anything: the usual case, on every update of the feed.
    if (!this.list.length && !this.rows.length) return;
    const now = this.now();
    this.rows = this.list.map((f): FollowRow => {
      const live = inFeed.find((r) => r.icao24 === f.icao24);
      if (live) return { ...f, state: "live", report: live };
      const away = this.away.get(f.icao24);
      return away && now - away.t <= GAP_S
        ? { ...f, state: "away", report: away }
        : { ...f, state: "unavailable" };
    });
  }
}
