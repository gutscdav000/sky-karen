import {
  start,
  advance,
  flightTrack,
  modeFor,
  reduceMode,
  scrubs,
  type Mode,
  type ModeAction,
  type Airport,
  type DetailsResult,
  type FeedState,
  type Flight,
  type FlightSource,
} from "../data.ts";
import type { TraceState } from "../features/flight-mode/view.ts";
import type { Trace } from "../domain/trace.ts";
import type { Style } from "../rendering/themes/styles.ts";
import type { Scene } from "../rendering/scene.ts";
export class Explorer {
  readonly source: FlightSource;
  flights = $state.raw<readonly Flight[]>([]);
  /** The selected aircraft. A live feed can start empty, and aircraft leave. */
  selected = $state.raw<Flight | undefined>();
  /** Live sources only: status and attribution of the feed. */
  feed = $state.raw<FeedState | undefined>();
  /**
   * Counts the aircraft whose details have loaded. Search reads it to index
   * their registrations.
   */
  detailsLoaded = $state(0);
  private withDetails = new Set<string>();
  /** The source's render delay, read again after each source update. */
  private renderDelay = $state<number | undefined>();
  style = $state<Style>("blue-hour");
  playing = $state(!matchMedia("(prefers-reduced-motion: reduce)").matches);
  mode = $state.raw<Mode>({ kind: "live" });
  /** Flight mode only: the trace request of the tracked aircraft. */
  trace = $state.raw<TraceState | undefined>();
  /** Counts trace requests, so an old answer never replaces a newer one. */
  private traceRequest = 0;
  second = $state(start);
  private time = start;
  compact = $state(matchMedia("(max-width:759px), (max-height:550px)").matches);
  collapsed = $state(this.compact);
  open = $state(true);
  chasing = $state(false);
  tilt = $state(0);
  scene = $state.raw<Scene>();
  constructor(source: FlightSource) {
    this.source = source;
    this.mode = modeFor(source.capabilities);
    if (this.mode.kind === "live") this.second = this.time = this.liveTime();
    this.flights = source.flights();
    this.feed = source.feed?.();
    this.renderDelay = source.renderDelayS?.();
    this.selected = this.flights[0];
  }
  /** Follow source updates until the returned function is called. */
  connect() {
    return this.source.subscribe(() => this.update());
  }
  /** Read the source again. The selection follows its aircraft, or clears when it is gone. */
  update() {
    this.flights = this.source.flights();
    this.feed = this.source.feed?.();
    this.renderDelay = this.source.renderDelayS?.();
    const old = this.selected;
    if (!old || this.flights.includes(old)) return;
    const same = this.flights.find((f) => f.icao24 === old.icao24);
    if (same) this.selected = same;
    else this.deselect();
  }
  /** Clear the selection, for example when the aircraft left the feed. */
  deselect() {
    const chasing = this.chasing;
    this.selected = undefined;
    // Without a selection, the scene frames where the chased aircraft was last drawn.
    if (chasing) this.chase(false);
  }
  /**
   * Live sources only: the static details of one aircraft. The source caches
   * them, so each address is fetched once per session.
   */
  loadDetails(icao24: string): Promise<DetailsResult> | undefined {
    const result = this.source.details?.(icao24);
    result?.then((r) => {
      if (r.kind !== "found" || this.withDetails.has(icao24)) return;
      this.withDetails.add(icao24);
      this.detailsLoaded++;
    });
    return result;
  }
  /** Tell a live source what is in view. Called every frame; cheap. */
  syncFocus() {
    this.source.focus?.({
      bbox: this.scene?.viewBox(this.selected, this.time) ?? null,
      sel: this.selected?.icao24 ?? null,
    });
  }
  /** The playback time, in seconds of the source's clock. */
  get now() {
    return this.time;
  }
  /** The simulator speed; live data always runs at real time. */
  get speed() {
    return scrubs(this.mode) ? this.mode.speed : 1;
  }
  /** Seconds behind real time with live data, or undefined in the simulator. */
  get delayS() {
    return scrubs(this.mode) ? undefined : this.renderDelay;
  }
  dispatch(action: ModeAction) {
    this.mode = reduceMode(this.mode, this.source.capabilities, action);
    if (this.mode.kind !== "flight") this.trace = undefined;
  }
  /** True if "Track this flight" can enter flight mode now. */
  get canTrack() {
    return this.mode.kind === "live" && !!this.source.trace;
  }
  /** Enter flight mode for one aircraft (from live only) and load its trace. */
  track(icao24: string) {
    if (!this.canTrack) return;
    this.dispatch({ type: "track", icao24 });
    this.loadTrace();
  }
  /** Leave flight mode, back to live. */
  untrack() {
    this.dispatch({ type: "untrack" });
  }
  /** Flight mode only: request the trace of the tracked aircraft (again). */
  loadTrace() {
    const mode = this.mode;
    const load = this.source.trace;
    if (mode.kind !== "flight" || !load) return;
    const { icao24 } = mode;
    const request = ++this.traceRequest;
    this.trace = { icao24 };
    load.call(this.source, icao24).then((result) => {
      if (request !== this.traceRequest || this.mode.kind !== "flight") return;
      this.trace = { icao24, result };
      if (result.kind === "found") this.frameTrace();
    });
  }
  /** Flight mode only: the found trace of the tracked aircraft, to draw. */
  get shownTrace(): Trace | undefined {
    const r = this.trace?.result;
    return this.mode.kind === "flight" &&
      this.trace?.icao24 === this.mode.icao24 &&
      r?.kind === "found"
      ? r.trace
      : undefined;
  }
  /** Fit the whole drawn trace on screen (leaves chase). */
  frameTrace() {
    const trace = this.shownTrace;
    if (!trace || !this.scene) return;
    if (this.chasing) this.chase(false);
    this.scene.setTrace(trace);
    this.scene.frameTrace(
      !matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
  /** Data sources to credit for the trace on screen; empty without one. */
  get traceAttribution(): readonly string[] {
    const r = this.trace?.result;
    return r?.kind === "found" ? r.trace.attribution : [];
  }
  /** Live time: Unix seconds, the render delay behind the wall clock. */
  private liveTime() {
    return Date.now() / 1000 - (this.source.renderDelayS?.() ?? 0);
  }
  tick(elapsed: number) {
    // Live mode follows the wall clock and ignores pause.
    if (!scrubs(this.mode)) this.time = this.liveTime();
    else if (this.playing)
      this.time = advance(this.time, elapsed, this.mode.speed);
    this.second = Math.floor(this.time);
    return this.time;
  }
  seek(t: number) {
    if (!scrubs(this.mode)) return;
    this.second = this.time = t;
  }
  local = $state(false);
  previewTampa() {
    // The simulated arrival crosses the airport in seconds. Start on both aircraft.
    this.playing = false;
    this.seek(start);
    const tampa = this.flights
      .flatMap((f) => (f.route ? [f.route.from, f.route.to] : []))
      .find((a) => a.code === "TPA");
    if (tampa) this.airport(tampa);
  }
  airport(port: Airport) {
    if (this.chasing) this.chase(false);
    this.collapsed = this.compact;
    const route = this.selected?.route;
    if (route?.from.code !== port.code && route?.to.code !== port.code) {
      const arrival = this.flights.find((f) => f.route?.to.code === port.code);
      if (arrival) this.select(arrival, true);
    }
    this.scene?.orbit.focus(port.point);
  }
  select(f?: Flight, keepView = false) {
    this.open = true;
    if (!f) return;
    this.collapsed = this.compact;
    this.selected = f;
    if (this.chasing) this.scene?.orbit.frame(flightTrack(f, this.time), false);
    else if (!keepView) this.frameRoute();
  }
  chase(active: boolean) {
    if (active && !this.selected) return;
    this.chasing = active;
    this.scene?.reset(active, this.selected, this.time);
  }
  frameRoute() {
    if (this.chasing) this.chase(false);
    if (!this.selected) return;
    this.scene?.orbit.frame(
      flightTrack(this.selected, this.time),
      !matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
}
