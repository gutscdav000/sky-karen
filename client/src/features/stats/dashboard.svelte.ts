import { contains } from "../../data/live/coverage.ts";
import type { Flight } from "../../domain/flight.ts";
import type { BBox } from "../../domain/source.ts";
import type {
  GlobalStats,
  ListedAircraft,
  RegionStats,
} from "../../domain/stats.ts";
import type { Explorer } from "../../state/explorer.svelte.ts";
import { NO_FILTERS, type Filters } from "../flight-filter/filter.ts";
import { loadCountryAt } from "./countries.ts";
import { StatsTally, type Observation } from "./tally.ts";

export type Scope = "global" | "region";

/** Aircraft counted between two pauses: about a millisecond of work. */
const SLICE = 200;
/** Seconds between counts of a source without feed updates (the simulation). */
const REFRESH_S = 10;
/** Camera range, in Earth radii, for an aircraft that is not loaded yet. */
const AIRCRAFT_RANGE = 0.1;

/**
 * The state of the statistics dashboard (F-24). While it is open it follows
 * the feed: per update that the app got anyway, one request for the server's
 * global statistics, or one count of the aircraft on the map. It never asks
 * the live feed for anything, and does nothing while it is closed.
 */
export class Dashboard {
  open = $state(false);
  scope = $state<Scope>("global");
  global = $state.raw<GlobalStats | undefined>();
  region = $state.raw<RegionStats | undefined>();
  /** Why `global` is missing or not the newest. */
  problem = $state<string | undefined>();
  /** The feed update last asked or counted for; undefined: none. */
  private done: { update: number | undefined } | undefined;
  /** A request for the global statistics is running. */
  private asking = false;
  /** Counts the regional counts, so an old one stops. */
  private run = 0;

  constructor(private readonly app: Explorer) {}

  /** The simulation has no server, so no global statistics. */
  get hasGlobal(): boolean {
    return !!this.app.source.stats;
  }

  show() {
    this.open = true;
    this.choose(this.hasGlobal ? this.scope : "region");
  }
  close() {
    this.open = false;
    this.run++;
  }
  choose(scope: Scope) {
    this.scope = scope;
    this.done = undefined;
    this.sync();
  }

  /** Follows the feed. Cheap: call it after each update, or more often. */
  sync() {
    if (!this.open) return;
    const { source } = this.app;
    const update = source.lastUpdate
      ? source.lastUpdate()?.revision
      : Math.floor(this.app.now / REFRESH_S);
    if (this.done && this.done.update === update) return;
    if (this.scope === "region") {
      // Before the first data there is nothing to count, which is not zero.
      if (update === undefined) return;
      this.done = { update };
      void this.count();
    } else if (source.stats && !this.asking) {
      this.done = { update };
      void this.ask(source.stats.bind(source));
    }
  }

  private async ask(stats: NonNullable<Explorer["source"]["stats"]>) {
    this.asking = true;
    const result = await stats();
    this.asking = false;
    if (result.kind === "found") {
      this.global = result.stats;
      this.problem = undefined;
    } else
      this.problem = this.global
        ? "New global statistics are not available. These are the last ones."
        : "Global statistics are not available now. The next feed update asks again.";
  }

  /** Counts the aircraft in view, in slices so that no frame waits. */
  private async count() {
    const run = ++this.run;
    const { app } = this;
    const { source } = app;
    const countryAt = await loadCountryAt().catch(() => undefined);
    if (run !== this.run) return;
    const box = app.scene?.viewBox(app.selected, app.now) ?? null;
    const loaded = source.coverage?.();
    const partial = loaded !== undefined && !contains(loaded, box);
    const updateTime = source.lastUpdate?.()?.serverTime;
    // Every aircraft that is loaded: the dashboard has no filter.
    const flights = app.flights;
    const tally = new StatsTally(countryAt);
    for (let from = 0; from < flights.length; from += SLICE) {
      if (from) await new Promise((resolve) => setTimeout(resolve));
      if (run !== this.run) return;
      const drawn = source.drawn?.();
      for (const f of flights.slice(from, from + SLICE)) {
        const at = observe(f, app.now, drawn);
        if (inside(box, at)) tally.add(f, at);
      }
    }
    this.region = { ...tally.finish(), box, partial, updateTime };
  }

  /** Selects an aircraft of a list on the map, and closes the dashboard. */
  openAircraft(a: Pick<ListedAircraft, "icao24" | "lat" | "lon">) {
    const { app } = this;
    this.close();
    // The aircraft was picked here: a filter must not hide it.
    app.resetFilters();
    const f = app.flights.find((f) => f.icao24 === a.icao24);
    if (f) return app.select(f);
    this.leaveAircraft();
    // Like a link: the feed is asked for the aircraft, and selects it.
    app.deselect();
    const { lat, lon } = a;
    app.restore({
      sel: a.icao24,
      cam: { lat, lon, range: AIRCRAFT_RANGE, tilt: 0 },
    });
  }

  /** Opens the map with only these filters, and closes the dashboard. */
  openGroup(filters: Partial<Filters>) {
    const { app } = this;
    this.close();
    this.leaveAircraft();
    app.setFilters({ ...NO_FILTERS, ...filters });
    const orbit = app.scene?.orbit;
    if (this.scope !== "global" || !orbit) return;
    const { lon, lat } = orbit.view;
    orbit.overview([{ lon, lat, altitude: 0 }]);
  }

  /** Flight mode and chase show one aircraft only. */
  private leaveAircraft() {
    const { app } = this;
    if (app.mode.kind === "flight") app.untrack();
    if (app.chasing) app.chase(false);
  }
}

/** Where an aircraft is and what is known about it, without drawing a frame. */
function observe(
  f: Flight,
  now: number,
  drawn: ReturnType<NonNullable<Explorer["source"]["drawn"]>> | undefined,
): Observation {
  const { lat, lon, altitude, speed } =
    drawn?.position(f.icao24) ?? f.position(now);
  const telemetry = drawn?.telemetry(f.icao24) ?? f.telemetry?.(now);
  if (!telemetry)
    // The simulation knows every value, and simulates no ground traffic.
    return { lat, lon, altitude, speed, onGround: false };
  return {
    lat,
    lon,
    altitude: telemetry.altitude,
    speed: telemetry.speed,
    onGround: telemetry.onGround,
    // An aircraft without new reports gets old on the map, before or without
    // a flag from the feed.
    stale: telemetry.stale || telemetry.motion === "stale",
  };
}

function inside(box: BBox | null, { lat, lon }: Observation): boolean {
  if (!box) return true;
  const [west, south, east, north] = box;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}
