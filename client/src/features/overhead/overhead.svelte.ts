import type { Explorer } from "../../state/explorer.svelte.ts";
import { NO_FILTERS } from "../flight-filter/filter.ts";
import {
  RADII_MI,
  circleCoverage,
  nearbyAircraft,
  type Candidate,
  type Coverage,
  type Fix,
  type RadiusMi,
} from "./nearby.ts";
import { overheadStatus, type OverheadStatus } from "./text.ts";

/** Seconds between new rankings, so rows do not move under a finger. */
const REFRESH_S = 5;

export interface OverheadView extends OverheadStatus {
  candidates: Candidate[];
  coverage: Coverage;
  /** How far the positions are behind real time, seconds. */
  behindS: number;
}

/**
 * The state of "What just flew over me?" (F-17). It only reads what the app
 * already has. The location never reaches the source, so neither it nor the
 * radius can change a request.
 */
export class Overhead {
  private fix = $state.raw<Fix | undefined>();
  radiusMi = $state<RadiusMi>(RADII_MI[0]);
  private opened = $state(false);
  constructor(private readonly app: Explorer) {}

  /** The control shows: live aircraft, and a valid location. */
  get available(): boolean {
    return !!this.fix && this.app.mode.kind === "live";
  }
  get open(): boolean {
    return this.opened && this.available;
  }
  /**
   * The browser's location, or undefined when there is none any more: the
   * control, the list and everything computed from the location go. An open
   * list shows again if the location was only unavailable for a moment.
   */
  locate(fix: Fix | undefined) {
    this.fix = fix;
  }
  toggle() {
    this.opened = !this.open && this.available;
  }
  close() {
    this.opened = false;
  }

  /** What the open panel shows; undefined while it is closed. */
  readonly view: OverheadView | undefined = $derived.by(() => {
    const { fix, radiusMi, app } = this;
    if (!fix || !this.open) return undefined;
    void this.refresh;
    void app.detailsLoaded;
    void app.held; // new positions after a pause: rank them at once
    const { feed } = app;
    // Only what is already drawn: drawing here would move the motion model on,
    // and with it a chase's requested area or an aircraft's removal.
    const drawn = app.source.drawn?.();
    const behindS = drawn?.behindS ?? app.delayS ?? 0;
    const held = drawn?.held;
    const { candidates, pending } = nearbyAircraft(app.filteredFlights, {
      fix,
      radiusMi,
      position: (f) => drawn?.position(f.icao24) ?? f.position(app.now),
      telemetry: (f) =>
        drawn ? drawn.telemetry(f.icao24) : f.telemetry?.(app.now),
      behindS,
      held,
      details: (id) => app.source.loadedDetails?.(id),
    });
    const coverage = circleCoverage(app.source.coverage?.(), fix, radiusMi);
    const { accuracyM } = fix;
    const count = candidates.length;
    // Nothing moves under a finger yet: do not wait for the next ranking.
    if (!count || pending) void app.second;
    return {
      candidates,
      coverage,
      behindS,
      ...overheadStatus({
        feed,
        coverage,
        radiusMi,
        count,
        accuracyM,
        held,
        pending,
        filtered: app.filters !== NO_FILTERS,
      }),
    };
  });
  private readonly refresh = $derived.by(() =>
    Math.floor(this.app.second / REFRESH_S),
  );

  /**
   * Selects the aircraft like a pick on the map, and flies once to where it
   * is drawn now. In chase, the chase moves to it instead.
   */
  select(icao24: string) {
    const { app } = this;
    const f = app.flights.find((f) => f.icao24 === icao24);
    if (!f) return;
    app.select(f, true);
    // A filter can hide the aircraft of a row just before the click.
    if (app.selected?.icao24 === icao24 && !app.chasing)
      app.center(app.source.drawn?.().position(icao24) ?? f.position(app.now));
    // Compact screens: the details card takes the list's place.
    if (app.compact) this.close();
  }
}
