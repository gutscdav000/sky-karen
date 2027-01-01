import {
  start,
  advance,
  flightTrack,
  modeFor,
  reduceMode,
  scrubs,
  type AircraftDetails,
  type Mode,
  type ModeAction,
  type Airport,
  type DetailsResult,
  type FeedState,
  type Flight,
  type FlightSource,
  type Position,
} from "../data.ts";
import { COMPACT_QUERY } from "../compact.ts";
import type { TraceState } from "../features/flight-mode/view.ts";
import { visibleFlights } from "../features/flight-mode/visible.ts";
import type { Trace, TraceResult } from "../domain/trace.ts";
import {
  lastTracePoint,
  playScrub,
  sampleTrace,
  scrubAt,
  scrubRange,
  type ScrubPhase,
  type ScrubRange,
} from "../features/playback/scrub.ts";
import { globeHeight } from "../rendering/height.ts";
import type { Style } from "../rendering/themes/styles.ts";
import {
  RouteSelection,
  type RouteSelectionState,
} from "../features/route-line/selection.ts";
import { routePlan, type RoutePlan } from "../features/route-line/route.ts";
import { chaseBox } from "../rendering/camera/view-box.ts";
import type { Scene } from "../rendering/scene.ts";
import {
  NO_FILTERS,
  compileFilters,
  countActive,
  followsMotion,
  followsTime,
  type Filters,
} from "../features/flight-filter/filter.ts";
import type { SharedView } from "../features/share/link.ts";
import { airportByCode } from "../features/flight-search/airports.ts";
/** Seconds between trace refreshes while flight mode stays open (the server caches 5 min). */
export const TRACE_REFRESH_S = 300;

/** Whether the camera may fly to a new view, or must jump. */
const animates = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Flight mode with a found trace: what the playback bar shows, each frame. */
export interface ScrubView {
  range: ScrubRange;
  /** The scrubbed time; null at the live end. */
  at: number | null;
  /** The shown time: `at`, or the live end. */
  t: number;
  /** True if the tracked aircraft is in the live data. */
  live: boolean;
  /** `live` while the aircraft is drawn at its live position. */
  phase: ScrubPhase | "live";
  /** The drawn position of the tracked aircraft. */
  position: Position;
  ground: boolean;
}

/** The dashed join from the last trace position to the live position. */
export interface TraceJoin {
  from: Position;
  to: Position;
}

export class Explorer {
  readonly source: FlightSource;
  flights = $state.raw<readonly Flight[]>([]);
  /**
   * The chosen aircraft, even while a filter hides it: only for what must not
   * change then, such as requests. Everything else reads `selected`. A live
   * feed can start empty, and aircraft leave.
   */
  chosen = $state.raw<Flight | undefined>();
  /** The flight filters (F-23); set them with `setFilters`. */
  filters = $state.raw<Filters>(NO_FILTERS);
  /** Live sources only: status and attribution of the feed. */
  feed = $state.raw<FeedState | undefined>();
  /**
   * Counts the details that have loaded, also again for one aircraft. The
   * search and the filters read it: details hold registrations and routes.
   */
  detailsLoaded = $state(0);
  private counted = new WeakSet<AircraftDetails>();
  /** The source's render delay, read again after each source update. */
  private renderDelay = $state<number | undefined>();
  style = $state<Style>("blue-hour");
  /** Shade the night side of the globe (F-26). */
  night = $state(false);
  playing = $state(!matchMedia("(prefers-reduced-motion: reduce)").matches);
  mode = $state.raw<Mode>({ kind: "live" });
  /** Flight mode only: the trace request of the tracked aircraft. */
  trace = $state.raw<TraceState | undefined>();
  /** Counts trace requests, so an old answer never replaces a newer one. */
  private traceRequest = 0;
  /** The next trace refresh while flight mode stays open. */
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** The refresh scheduled last, until it starts or is cancelled. */
  private refresh: symbol | undefined;
  /** Flight mode with a found trace: the scrub state, updated by tick. */
  scrub = $state.raw<ScrubView | undefined>();
  /** Flight mode: the join to the live position while the aircraft is live; set by tick. */
  join: TraceJoin | undefined;
  /** The tracked aircraft at its trace position, while it is not drawn live. */
  private scrubbed: Flight | undefined;
  /**
   * Flight mode: the tracked aircraft after it left the feed, for the filters:
   * its last callsign and metadata, at its place in the trace.
   */
  private departed = $state.raw<Flight | undefined>();
  /**
   * A filter ended the chase of this aircraft; `moves` is `orbit.moves` at
   * that time. See `syncFocus`.
   */
  private hiddenChase: { icao24: string; moves?: number } | undefined;
  private drawn:
    { from: readonly Flight[]; with: Flight; list: Flight[] } | undefined;
  /** The last filter result, and everything it was made from. */
  private filtered:
    | {
        from: readonly Flight[];
        filters: Filters;
        trackedId: string | undefined;
        trackedPasses: boolean | undefined;
        details: number;
        second: number;
        list: readonly Flight[];
        hidden: ReadonlySet<string>;
      }
    | undefined;
  private visible:
    | { from: readonly Flight[]; mode: Mode; list: readonly Flight[] }
    | undefined;
  second = $state(start);
  /** Live sources: the last drawn frame was held; see `DrawnState`. */
  held = $state(false);
  private time = start;
  compact = $state(matchMedia(COMPACT_QUERY).matches);
  collapsed = $state(this.compact);
  open = $state(true);
  chasing = $state(false);
  tilt = $state(0);
  scene = $state.raw<Scene>();
  /** The route and trace of the explicitly selected aircraft (live sources). */
  private routeState = $state.raw<RouteSelectionState | undefined>();
  private readonly routes: RouteSelection;
  /** A link's view whose aircraft is not in the feed yet (see restore). */
  private pending: SharedView | undefined;
  /** The next found trace keeps the camera: a link placed it. */
  private holdCamera = false;
  /** The test of `filters`; undefined when nothing is filtered. */
  private readonly passes = $derived(
    compileFilters(this.filters, (id) => this.loadedDetails(id)),
  );
  private readonly trackedId = $derived(
    this.mode.kind === "flight" ? this.mode.icao24 : undefined,
  );
  /**
   * Flight mode: true if the tracked aircraft passes the filters where its
   * history draws it. Undefined while its live flight decides instead. Its
   * own `$derived`: playback moves it every frame, the fleet does not follow.
   */
  private readonly trackedPasses: boolean | undefined = $derived.by(() => {
    const { trackedId, passes, departed } = this;
    if (!trackedId || !passes) return undefined;
    // Details load, and their route expires.
    void this.detailsLoaded;
    void this.second;
    if (departed) return passes(departed, this.time);
    if (!followsMotion(this.filters)) return undefined;
    if (!this.scrub || this.scrub.phase === "live") return undefined;
    const live = this.flights.find((f) => f.icao24 === trackedId);
    return live && passes(this.inHistory(live), this.time);
  });
  /** The selected address: the same through feed updates that replace the Flight. */
  private readonly selectedId = $derived(this.selected?.icao24);
  /**
   * The route line of the selected aircraft, while its card is open; none in
   * the simulator (its flights draw their plan) or when the route is unknown.
   */
  readonly routeLine: RoutePlan | undefined = $derived.by(() => {
    const state = this.routeState;
    const mode = this.mode;
    if (!state || !this.open || state.icao24 !== this.selectedId)
      return undefined;
    return routePlan({
      icao24: state.icao24,
      route: state.route,
      trace: state.trace,
      tracked: mode.kind === "flight" && mode.icao24 === state.icao24,
    });
  });
  constructor(source: FlightSource) {
    this.source = source;
    this.routes = new RouteSelection(
      {
        details:
          source.details && ((id, wanted) => source.details!(id, wanted)),
        trace: source.trace && ((id) => this.requestTrace(id)),
      },
      (state) => (this.routeState = state),
    );
    this.mode = modeFor(source.capabilities);
    if (this.mode.kind === "live") this.second = this.time = this.liveTime();
    this.flights = source.flights();
    this.feed = source.feed?.();
    this.renderDelay = source.renderDelayS?.();
    this.selected = this.flights[0];
  }
  /**
   * The selected aircraft, unless a filter hides it. It stays chosen then:
   * it returns when it passes again, and the requests to the server do not
   * change (`syncFocus`).
   */
  get selected(): Flight | undefined {
    const f = this.chosen;
    return f && this.hides(f.icao24) ? undefined : f;
  }
  set selected(f: Flight | undefined) {
    this.chosen = f;
  }
  /**
   * Runs the filters over the flights, or returns the last result while
   * nothing it depends on changed. Undefined when nothing is filtered. No
   * request: a filter reads only what is loaded. Some filters run again each
   * second; see `followsTime`.
   */
  private applyFilters() {
    const { filters, flights: from, passes, detailsLoaded: details } = this;
    if (!passes) return undefined;
    const { trackedId, trackedPasses } = this;
    const second = followsTime(filters) ? this.second : 0;
    const old = this.filtered;
    if (
      old?.from === from &&
      old.filters === filters &&
      old.trackedId === trackedId &&
      old.trackedPasses === trackedPasses &&
      old.details === details &&
      old.second === second
    )
      return old;
    const hidden = new Set<string>();
    let list: readonly Flight[] = from.filter((f) => {
      const pass =
        f.icao24 === trackedId && trackedPasses !== undefined
          ? trackedPasses
          : passes(f, this.time);
      if (!pass) hidden.add(f.icao24);
      return pass;
    });
    // Also one that left the feed, so that is not in the list.
    if (trackedId && trackedPasses === false) hidden.add(trackedId);
    // The same aircraft: keep the list, so nothing that reads it runs again.
    if (
      old?.list.length === list.length &&
      list.every((f, i) => f === old.list[i])
    )
      list = old.list;
    return (this.filtered = {
      from,
      filters,
      trackedId,
      trackedPasses,
      details,
      second,
      list,
      hidden,
    });
  }
  /** The flights that pass the filters: `flights` itself without filters. */
  get filteredFlights(): readonly Flight[] {
    return this.applyFilters()?.list ?? this.flights;
  }
  /** True if a filter hides this aircraft. */
  private hides(icao24: string): boolean {
    return this.applyFilters()?.hidden.has(icao24) ?? false;
  }
  setFilters(filters: Filters) {
    this.filters = countActive(filters) ? filters : NO_FILTERS;
    this.leaveHidden();
  }
  resetFilters() {
    this.setFilters(NO_FILTERS);
  }
  /** Chase and flight mode follow one aircraft: end them when a filter hides it. */
  private leaveHidden() {
    if (this.mode.kind === "flight" && this.hides(this.mode.icao24))
      this.untrack();
    if (this.chasing && !this.selected) {
      this.chase(false);
      if (this.chosen)
        this.hiddenChase = {
          icao24: this.chosen.icao24,
          moves: this.scene?.orbit.moves,
        };
    }
  }
  /** Follow source updates until the returned function is called. */
  connect() {
    const stop = this.source.subscribe(() => this.update());
    return () => {
      stop();
      this.cancelRefresh();
      // An answer still under way must not schedule another refresh.
      this.traceRequest++;
    };
  }
  /** Read the source again. The selection follows its aircraft, or clears when it is gone. */
  update() {
    const before = this.flights;
    this.flights = this.source.flights();
    this.followDeparted(before);
    this.feed = this.source.feed?.();
    this.renderDelay = this.source.renderDelayS?.();
    if (this.pending) this.applyPending();
    const old = this.chosen;
    if (old && !this.flights.includes(old)) {
      const same = this.flights.find((f) => f.icao24 === old.icao24);
      if (same) this.selected = same;
      else this.deselect();
    }
    this.leaveHidden();
  }
  /** Keeps `departed` in step with a new flight list; `before` is the old one. */
  private followDeparted(before: readonly Flight[]) {
    const { mode } = this;
    if (mode.kind !== "flight") return;
    const { icao24 } = mode;
    const is = (f: Flight) => f.icao24 === icao24;
    const last = before.find(is);
    if (this.flights.some(is)) this.departed = undefined;
    else if (last) this.departed = this.inHistory(last);
  }
  /** Flight mode, for the filters: aircraft f where its history draws it. */
  private inHistory(f: Flight): Flight {
    return {
      icao24: f.icao24,
      callsign: f.callsign,
      meta: f.meta,
      route: f.route,
      position: (t) => this.scrub?.position ?? f.position(t),
      telemetry: () => ({
        altitude: this.scrub?.position.altitude,
        speed: this.scrub?.position.speed,
        onGround: this.scrub?.ground,
      }),
    };
  }
  /**
   * Open the view of a shared link. The camera moves at once (once the scene
   * exists); the aircraft is selected as soon as it is in the feed, unless
   * the user picks another one first.
   */
  restore(view: SharedView) {
    if (view.filters) this.setFilters(view.filters);
    const board = view.board && airportByCode(view.board);
    if (board) this.openBoard(board);
    if (view.cam && !view.chase) this.scene?.orbit.setView(view.cam);
    this.pending = view.sel ? view : undefined;
    this.applyPending();
  }
  private applyPending() {
    const view = this.pending;
    const f = view && this.flights.find((f) => f.icao24 === view.sel);
    if (!view || !f) return;
    this.pending = undefined;
    if (this.hides(f.icao24)) return;
    this.select(f, true);
    if (view.flight && this.canTrack && !this.board) {
      // A found trace would frame itself: the link's camera wins.
      this.holdCamera = !!view.cam;
      this.track(f.icao24);
      if (view.at !== undefined) this.dispatch({ type: "scrub", at: view.at });
    }
    if (view.chase) this.chase(true);
  }
  /** The view for a shareable link. */
  sharedView(): SharedView {
    const mode = this.mode;
    return {
      sel: this.selected?.icao24,
      cam: this.scene?.orbit.view,
      chase: this.chasing || undefined,
      flight: mode.kind === "flight" || undefined,
      at: mode.kind === "flight" ? (mode.at ?? undefined) : undefined,
      filters: this.filters === NO_FILTERS ? undefined : this.filters,
      board: this.board?.airport?.code,
    };
  }
  /** Clear the selection, for example when the aircraft left the feed. */
  deselect() {
    const chasing = this.chasing;
    this.selected = undefined;
    this.routes.select(undefined);
    // Without a selection, the scene frames where the chased aircraft was last drawn.
    if (chasing) this.chase(false);
  }
  /**
   * Live sources only: the details of one aircraft. The source caches them
   * for a few minutes.
   */
  loadDetails(icao24: string): Promise<DetailsResult> | undefined {
    const result = this.source.details?.(
      icao24,
      () => this.chosen?.icao24 === icao24,
    );
    result?.then((r) => {
      if (r.kind !== "found" || this.counted.has(r.details)) return;
      this.counted.add(r.details);
      this.detailsLoaded++;
    });
    return result;
  }
  /** Details that are already loaded, without a request. */
  readonly loadedDetails = (icao24: string): AircraftDetails | undefined =>
    this.source.loadedDetails?.(icao24);
  /**
   * Tell a live source what is in view. Called every frame; cheap. A filter
   * causes no request: after it ended a chase, the box stays the one of the
   * chase until the camera moves or another aircraft is chosen. The airport
   * board needs the whole world, which is also the cheapest request: without
   * a box, the server follows no small area.
   */
  syncFocus() {
    const { chosen, scene, hiddenChase: held } = this;
    if (
      held &&
      (held.icao24 !== chosen?.icao24 || held.moves !== scene?.orbit.moves)
    )
      this.hiddenChase = undefined;
    this.source.focus?.({
      bbox:
        (this.board
          ? null
          : this.hiddenChase && chosen
            ? chaseBox(chosen.position(this.time))
            : scene?.viewBox(this.selected, this.time)) ?? null,
      // A linked aircraft that is not in the feed yet: ask for it. One that a
      // filter hides stays in the request, so a filter never causes a poll.
      sel: this.chosen?.icao24 ?? this.pending?.sel ?? null,
    });
  }
  /** The playback time, in seconds of the source's clock. */
  get now() {
    return this.time;
  }
  /**
   * The time of the day/night shading, Unix seconds: the scrubbed time in the
   * simulator (on today's UTC date) and in flight history, else the current
   * time, not the delayed one of the live aircraft.
   */
  get solarTime(): number {
    const now = Date.now() / 1000;
    if (this.mode.kind === "sim") return now - (now % 86400) + this.time;
    return (this.mode.kind === "flight" ? this.mode.at : null) ?? now;
  }
  /** The simulator or flight playback speed; live data always runs at real time. */
  get speed() {
    return scrubs(this.mode) ? this.mode.speed : 1;
  }
  /** Seconds behind real time with live data, or undefined in the simulator. */
  get delayS() {
    return this.mode.kind === "sim" ? undefined : this.renderDelay;
  }
  dispatch(action: ModeAction) {
    this.mode = reduceMode(this.mode, this.source.capabilities, action);
    if (this.mode.kind !== "flight") {
      this.trace = undefined;
      this.scrub = undefined;
      this.join = undefined;
      this.departed = undefined;
      this.cancelRefresh();
    }
  }
  /** True if "View flight history" can enter flight mode now. */
  get canTrack() {
    return this.mode.kind === "live" && !!this.source.trace;
  }
  /** Enter flight mode for one aircraft (from live only) and load its trace. */
  track(icao24: string) {
    if (!this.canTrack) return;
    this.dispatch({ type: "track", icao24 });
    this.loadTrace(false, true);
  }
  /** Leave flight mode, back to live. */
  untrack() {
    this.dispatch({ type: "untrack" });
  }
  /**
   * Flight mode only: request the trace of the tracked aircraft (again). A
   * refresh keeps the shown trace, the camera and the scrub position, and a
   * failed refresh keeps the old trace. While a trace is shown, it refreshes
   * every TRACE_REFRESH_S; see `scheduleRefresh`. With `reuse`, a fresh answer
   * that the selection already loaded (or is loading) takes the place of a new
   * request.
   */
  loadTrace(refresh = false, reuse = false) {
    const mode = this.mode;
    this.cancelRefresh();
    if (mode.kind !== "flight" || !this.source.trace) return;
    const { icao24 } = mode;
    const request = ++this.traceRequest;
    const keep = refresh && !!this.shownTrace;
    if (!keep) this.trace = { icao24 };
    // A trace the selection loaded moments ago is not requested again.
    const reused = reuse ? this.routes.reuse(icao24) : undefined;
    const answer = reused ?? this.requestTrace(icao24);
    if (!reused) this.routes.share(icao24, answer);
    answer.then((result) => {
      if (request !== this.traceRequest || this.mode.kind !== "flight") return;
      if (!keep || result.kind === "found") this.trace = { icao24, result };
      if (!keep) {
        if (result.kind === "found" && !this.holdCamera) this.frameTrace();
        this.holdCamera = false;
      }
      if (this.shownTrace)
        this.scheduleRefresh(
          result.kind === "unavailable" ? result.retryAfterS : undefined,
        );
    });
  }
  /**
   * Refresh the trace after TRACE_REFRESH_S, or after the Retry-After of a
   * failed refresh if that is longer. While the page is hidden, the refresh
   * waits until it is shown.
   */
  private scheduleRefresh(retryAfterS = 0) {
    this.cancelRefresh();
    const refresh = (this.refresh = Symbol());
    this.refreshTimer = setTimeout(
      async () => {
        await this.source.whenVisible?.();
        if (this.refresh === refresh) this.loadTrace(true);
      },
      Math.max(TRACE_REFRESH_S, retryAfterS) * 1000,
    );
  }
  private cancelRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.refresh = undefined;
  }
  /**
   * One trace request, for flight mode and the route line, which share its
   * answer: the source may retry it while either still wants it.
   */
  private requestTrace(icao24: string): Promise<TraceResult> {
    return this.source.trace!(
      icao24,
      () =>
        (this.mode.kind === "flight" && this.mode.icao24 === icao24) ||
        this.routes.wantsTrace(icao24),
    );
  }
  /**
   * True while a trail coloured by altitude is drawn: the trace in flight
   * mode, or the flown leg of the selected aircraft's route line.
   */
  get altitudeTrail(): boolean {
    return !!this.shownTrace || this.routeLine?.kind === "flown";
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
    this.scene.frameTrace(animates());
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
    // Live and flight mode follow the wall clock and ignore pause.
    if (this.mode.kind !== "sim") this.time = this.liveTime();
    else if (this.playing)
      this.time = advance(this.time, elapsed, this.mode.speed);
    const second = Math.floor(this.time);
    const newSecond = second !== this.second;
    if (newSecond) this.second = second;
    if (this.mode.kind === "live")
      this.held = this.source.drawn?.().held ?? false;
    this.updateScrub(elapsed);
    // Playback can leave a band within one second.
    if (newSecond || this.trackedPasses === false) this.leaveHidden();
    return this.time;
  }
  /** Flight mode: play the scrub position, and place the tracked aircraft. */
  private updateScrub(elapsed: number) {
    const trace = this.shownTrace;
    const mode = this.mode;
    if (!trace || mode.kind !== "flight") {
      this.scrub = undefined;
      this.join = undefined;
      return;
    }
    const flight = this.flights.find((f) => f.icao24 === mode.icao24);
    const now = flight?.position(this.time);
    const live =
      flight && now && (now.opacity ?? 1) > 0
        ? { t: this.time, position: now }
        : undefined;
    const range = scrubRange(trace, live?.t);
    let at = mode.at;
    if (at !== null && this.playing && elapsed > 0)
      at = playScrub(at, elapsed, mode.speed, range);
    // The live end moved back (the aircraft left the feed): stop there.
    if (at !== null && at > range.end) at = null;
    if (at !== mode.at) this.dispatch({ type: "scrub", at });
    const t = at ?? range.end;
    const sample =
      at === null && live ? undefined : sampleTrace(trace, t, live);
    this.join = live
      ? { from: lastTracePoint(trace), to: live.position }
      : undefined;
    this.scrub = {
      range,
      at,
      t,
      live: !!live,
      phase: sample?.phase ?? "live",
      position: sample?.position ?? now!,
      ground:
        sample?.ground ?? flight?.telemetry?.(this.time).onGround ?? false,
    };
  }
  /** Flight mode: the tracked aircraft drawn at its trace position, if it is not drawn live. */
  private get scrubbedFlight(): Flight | undefined {
    const mode = this.mode;
    const s = this.scrub;
    if (mode.kind !== "flight" || !s || s.phase === "live") return undefined;
    if (this.scrubbed?.icao24 !== mode.icao24) {
      const app = this;
      const { icao24 } = mode;
      this.scrubbed = {
        icao24,
        get callsign() {
          return (
            app.flights.find((f) => f.icao24 === icao24)?.callsign ??
            icao24.toUpperCase()
          );
        },
        scrubbed: true,
        position: () => app.scrub?.position ?? s.position,
        telemetry: () => ({ onGround: app.scrub?.ground ?? s.ground }),
      };
    }
    return this.scrubbed;
  }
  /**
   * The aircraft the scene draws as selected. In flight mode, while the
   * tracked aircraft is scrubbed back or not live, it is drawn at its trace
   * position instead of its live one.
   */
  get drawnSelected(): Flight | undefined {
    const s = this.scrubbedFlight;
    if (!s) return this.selected;
    return !this.selected || this.selected.icao24 === s.icao24
      ? s
      : this.selected;
  }
  /** The aircraft the scene draws: those that pass the filters, with the tracked one at its trace position. */
  get drawnFlights(): readonly Flight[] {
    const s = this.scrubbedFlight;
    const from = this.filteredFlights;
    if (!s) return from;
    const d = this.drawn;
    if (d?.from === from && d.with === s) return d.list;
    const list = from.filter((f) => f.icao24 !== s.icao24);
    list.push(s);
    this.drawn = { from, with: s, list };
    return list;
  }
  /**
   * The aircraft the scene draws, labels and picks: in flight mode only the
   * tracked one. `flights` keeps every aircraft, so the others stay live and
   * return as soon as flight mode ends.
   */
  get shownFlights(): readonly Flight[] {
    const from = this.drawnFlights;
    const v = this.visible;
    // Scrubbing changes the mode every frame; only the tracked address matters.
    if (
      v?.from === from &&
      (v.mode === this.mode ||
        (v.mode.kind === "flight" &&
          this.mode.kind === "flight" &&
          v.mode.icao24 === this.mode.icao24))
    )
      return v.list;
    const list = visibleFlights(from, this.mode);
    this.visible = { from, mode: this.mode, list };
    return list;
  }
  /**
   * The aircraft on the map, of all that are loaded: those in the feed, and a
   * tracked one that only its history still shows.
   */
  get aircraftCount(): { shown: number; total: number } {
    return {
      shown: this.shownFlights.length,
      total: this.flights.length + (this.departed ? 1 : 0),
    };
  }
  /** True while the flight playback moves: at the live end, or playing. */
  get flightPlaying() {
    return (
      this.mode.kind === "flight" && (this.mode.at === null || this.playing)
    );
  }
  /** Play or pause. In flight mode, pausing at the live end holds that time. */
  togglePlay() {
    const s = this.scrub;
    if (this.mode.kind === "flight" && s && this.mode.at === null) {
      this.dispatch({ type: "scrub", at: s.t });
      this.playing = false;
    } else this.playing = !this.playing;
  }
  /** Flight mode: scrub to a bar value (Unix seconds); the right end is live. */
  scrubTo(value: number) {
    const s = this.scrub;
    if (this.mode.kind !== "flight" || !s) return;
    this.dispatch({ type: "scrub", at: scrubAt(value, s.range) });
  }
  /** Flight mode: back to the live end. */
  toLive() {
    this.dispatch({ type: "scrub", at: null });
  }
  seek(t: number) {
    if (this.mode.kind !== "sim") return;
    this.second = this.time = t;
  }
  local = $state(false);
  /** How much the globe exaggerates aircraft height now. */
  heightScale = $state(globeHeight);
  previewTampa() {
    // The simulated arrival crosses the airport in seconds. Start on both aircraft.
    this.playing = false;
    this.seek(start);
    const tampa = this.flights
      .flatMap((f) => (f.route ? [f.route.from, f.route.to] : []))
      .find((a) => a.code === "TPA");
    if (tampa) this.airport(tampa);
  }
  visitAirport(port: Airport) {
    if (this.mode.kind === "flight") this.untrack();
    if (this.mode.kind === "sim" && port.code === "TPA")
      return this.previewTampa();
    this.airport(port);
    this.open = false;
  }
  activeAirport = $state.raw<Airport>();
  /** The airport board (F-18) while it is open; no airport until one is picked. */
  board = $state.raw<{ readonly airport?: Airport } | undefined>();
  /** Opens the board, or switches its airport. Live mode only; the camera stays. */
  openBoard(airport = this.activeAirport) {
    if (this.mode.kind === "live") this.board = { airport };
  }
  /** Browser Back from a board row's aircraft to the board; set where the link is written. */
  boardBack?: { leave(code: string): void };
  closeBoard() {
    this.board = undefined;
  }
  airport(port: Airport) {
    this.activeAirport = port;
    if (this.chasing) this.chase(false);
    this.collapsed = this.compact;
    const route = this.selected?.route;
    if (route?.from.code !== port.code && route?.to.code !== port.code) {
      const arrival = this.filteredFlights.find(
        (f) => f.route?.to.code === port.code,
      );
      if (arrival) this.select(arrival, true);
    }
    this.scene?.orbit.focus(port.point);
  }
  select(f?: Flight, keepView = false) {
    // A pick of the scrubbed aircraft selects its live flight. Without one
    // there is nothing to select: the next feed update would clear it again.
    if (f && f === this.scrubbed)
      f = this.flights.find((live) => live.icao24 === f!.icao24);
    // A pick that hit no aircraft changes nothing: a closed card stays closed.
    // Nor does a pick from a frame drawn just before a filter hid the aircraft.
    if (!f || this.hides(f.icao24)) return;
    this.pending = undefined;
    this.open = true;
    // Another aircraft (from search) leaves flight mode, so all aircraft show again.
    if (this.mode.kind === "flight" && f.icao24 !== this.mode.icao24)
      this.untrack();
    this.collapsed = this.compact;
    this.selected = f;
    // Only the trace of a live-mode selection: flight mode loads its own.
    this.routes.select(f.icao24, this.mode.kind === "live");
    if (this.chasing) this.scene?.orbit.frame(flightTrack(f, this.time), false);
    else if (!keepView) this.frameRoute();
  }
  /** Selects a loaded aircraft. If a filter hides it, the filters reset. */
  reveal(icao24: string) {
    const f = this.flights.find((f) => f.icao24 === icao24);
    if (!f) return;
    if (this.hides(icao24)) this.resetFilters();
    this.select(f);
  }
  chase(active: boolean) {
    if (active && !this.selected) return;
    this.chasing = active;
    this.hiddenChase = undefined;
    this.scene?.reset(active, this.selected, this.time);
  }
  frameRoute() {
    if (this.chasing) this.chase(false);
    if (!this.selected) return;
    this.scene?.orbit.frame(flightTrack(this.selected, this.time), animates());
  }
  /**
   * Fly to a drawn position, at regional zoom, once: the camera does not
   * follow. A position that is not valid or not drawn leaves the camera.
   */
  center({ lon, lat, opacity = 1 }: Position) {
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && opacity > 0)) return;
    this.scene?.orbit.regional([lon, lat], animates());
  }
}
