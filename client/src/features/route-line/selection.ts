// The route and trace of the selected live aircraft, loaded once per
// selection. Pure: no DOM, no Svelte.
import type { DetailsResult, Route } from "../../domain/flight.ts";
import type { TraceResult } from "../../domain/trace.ts";

/** Milliseconds a trace answer is reused (the server caches it 5 min). */
export const TRACE_REUSE_MS = 300_000;

/** What is known about the selected aircraft's route line. */
export interface RouteSelectionState {
  icao24: string;
  /** Undefined while the details load; null when the route is unknown. */
  route?: Route | null;
  /** The trace answer; undefined while it loads or when it is not requested. */
  trace?: TraceResult;
}

/** `wanted`: whether the selection still wants the answer, for retries. */
export interface RouteSelectionDeps {
  /** The source's cached details lookup. */
  details?(icao24: string, wanted: () => boolean): Promise<DetailsResult>;
  /** One trace request (costs one history request on the server). */
  trace?(icao24: string, wanted: () => boolean): Promise<TraceResult>;
  /** Wall clock, ms. */
  now?(): number;
}

/**
 * Follows the explicit selection. For a selected aircraft with a known
 * route, it requests the trace once; an answer for an older selection is
 * ignored. Trace answers are kept for TRACE_REUSE_MS, so flight mode and a
 * new selection of the same aircraft reuse them instead of asking again.
 * Failed requests (network errors) are not kept.
 */
export class RouteSelection {
  state: RouteSelectionState | undefined;
  private request = 0;
  private readonly traces = new Map<
    string,
    { at: number; result: Promise<TraceResult> }
  >();
  constructor(
    private readonly deps: RouteSelectionDeps,
    private readonly changed: (state: RouteSelectionState | undefined) => void,
  ) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private set(state: RouteSelectionState | undefined) {
    this.state = state;
    this.changed(state);
  }

  /**
   * Select an aircraft, or none. The same aircraft again changes nothing.
   * With `withTrace` false (flight mode), the trace is not requested.
   */
  select(icao24: string | undefined, withTrace = true) {
    if (icao24 === this.state?.icao24) return;
    const request = ++this.request;
    if (!icao24) return this.set(undefined);
    this.set({ icao24 });
    const details = this.deps.details?.(
      icao24,
      () => this.state?.icao24 === icao24,
    );
    details?.then((r) => {
      if (request !== this.request) return;
      const route = r.kind === "found" ? r.details.route : null;
      this.set({ ...this.state!, route });
      if (!route || !withTrace) return;
      const trace = this.trace(icao24);
      trace?.then((result) => {
        if (request === this.request)
          this.set({ ...this.state!, trace: result });
      });
    });
  }

  /** True while the route line of this aircraft can draw its trace. */
  wantsTrace(icao24: string): boolean {
    return this.state?.icao24 === icao24 && !!this.state.route;
  }

  /** A trace answer still fresh enough to reuse, without a request. */
  reuse(icao24: string): Promise<TraceResult> | undefined {
    const kept = this.traces.get(icao24);
    if (kept && this.now() - kept.at < TRACE_REUSE_MS) return kept.result;
    this.traces.delete(icao24);
    return undefined;
  }

  /**
   * Keep a trace request made elsewhere (flight mode), and show its answer
   * if that aircraft is still selected. A failed answer never replaces a
   * found trace, like a failed flight mode refresh.
   */
  share(icao24: string, result: Promise<TraceResult>) {
    this.keep(icao24, result);
    const request = this.request;
    result.then((r) => {
      const state = this.state;
      if (request !== this.request || state?.icao24 !== icao24) return;
      if (r.kind === "found" || state.trace?.kind !== "found")
        this.set({ ...state, trace: r });
    });
  }

  /** The reused answer, or a new request. */
  private trace(icao24: string): Promise<TraceResult> | undefined {
    const reused = this.reuse(icao24);
    if (reused) return reused;
    const result = this.deps.trace?.(icao24, () => this.wantsTrace(icao24));
    if (result) this.keep(icao24, result);
    return result;
  }

  private keep(icao24: string, result: Promise<TraceResult>) {
    const entry = { at: this.now(), result };
    this.traces.set(icao24, entry);
    result.then((r) => {
      const failed = r.kind === "unavailable" && r.reason === "error";
      if (failed && this.traces.get(icao24) === entry)
        this.traces.delete(icao24);
    });
  }
}
