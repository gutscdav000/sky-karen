// The live flight source: polls /api/v1/live, merges deltas, feeds the motion
// model, and exposes each aircraft as a Flight whose position(t) comes from
// the model.
import type { ApiClient, LiveApi } from "../../api/client.ts";
import type { LiveMeta, LiveResponse } from "../../api/types.ts";
import type {
  AircraftDetails,
  DetailsResult,
  FleetFrame,
  Flight,
  FlightMeta,
  Position,
  PositionSource,
  Telemetry,
} from "../../domain/flight.ts";
import type {
  BBox,
  ChaseDamping,
  DrawnState,
  FeedState,
  FlightSource,
  Focus,
} from "../../domain/source.ts";
import {
  ClockOffset,
  MOTION_PHASES,
  MotionFrame,
  MotionModel,
  toLatLon,
  type MotionConfig,
  type MotionPhase,
  type Vec3,
} from "../../motion/index.ts";
import type { MotionEngine, MotionMode } from "../../motion/engine.ts";
import { WorkerMotion, type WorkerLike } from "../../motion/worker/client.ts";
import {
  atCapacity,
  LivePoller,
  sessionReleased,
  type PollEvent,
  type PollerTiming,
  type Timer,
} from "./poller.ts";
import { LiveStore, toSample, type LiveChange, type LiveRow } from "./store.ts";
import { AircraftDetailsCache } from "./aircraft.ts";
import { loadTrace } from "./trace.ts";
import { nextRequestBox } from "./coverage.ts";
import { FEET_PER_METRE } from "../../domain/earth.ts";
import { emergencyOf, type EmergencyCode } from "../../domain/emergency.ts";
import type { TraceResult } from "../../domain/trace.ts";

const KNOTS_PER_MPS = 3600 / 1852;
const STALE = MOTION_PHASES.indexOf("stale");
const FPM_PER_MPS = 60 * FEET_PER_METRE;
/** OpenSky `position_source` codes (contract column `src`). */
const POSITION_SOURCES: readonly PositionSource[] = [
  "ADS-B",
  "ASTERIX",
  "MLAT",
  "FLARM",
];

export interface LiveSourceOptions {
  /** The header badge text. */
  label: string;
  client: ApiClient;
  /** MotionConfig overrides, for example from the URL. */
  motion?: Partial<MotionConfig>;
  /**
   * Keep `nextPollS` as configured. Otherwise it follows each response's
   * `next_poll_s`, and the draw delay with it (unless `delayS` is set).
   */
  fixedPollS?: boolean;
  poller?: Partial<PollerTiming>;
  timer?: Timer;
  /** Client wall clock, seconds. */
  now?: () => number;
  /**
   * Runs the motion model in the worker this returns (see motion/worker/).
   * Without it, or if it throws, the model runs on the main thread; it also
   * moves there if the worker fails later.
   */
  motionWorker?: () => WorkerLike;
  /**
   * Replaces the ports one poll goes through with other adapters, for
   * example ones that trace each call. Default: unchanged.
   */
  wrap?: (ports: LivePorts) => LivePorts;
}

/**
 * The stages that apply one poll's data, in this order. `LiveSource`
 * implements them; a wrapper can time each.
 */
export interface PollSteps {
  /** Updates the client-to-server clock offset. */
  observeClock(body: LiveResponse, sentS: number, receivedS: number): void;
  /** Merges the response into the rows and metadata. */
  applyStore(body: LiveResponse): LiveChange;
  /** Feeds the changed rows to the motion model. */
  ingestModel(change: LiveChange, serverTime: number): void;
  /** Rebuilds the flight list and tells the listeners. */
  rebuild(): void;
}

/**
 * The ports a live source goes through: the request, the handler of its
 * result, that handler's stages, and the feed state it publishes.
 */
export interface LivePorts {
  api: LiveApi;
  onPoll: (e: PollEvent) => void;
  steps: PollSteps;
  /** Sets the feed state (status, `ready`) and tells the listeners. */
  publish: (state: FeedState) => void;
  /**
   * The motion model's draw state of every aircraft at server time
   * `serverNow`. Runs once per rendered frame: the per-frame motion math.
   * Returns the model's one reused frame; see `MotionFrame`. With the
   * motion worker, it returns the newest frame the worker drew.
   */
  drawStates: (serverNow: number) => MotionFrame;
  /**
   * The motion worker drew the frame just put to use in `drawMs`
   * milliseconds, off the main thread. Does nothing; telemetry records it.
   */
  workerDraw: (drawMs: number) => void;
}

/**
 * One live aircraft. A new object replaces it when its callsign, metadata or
 * squawk changes; only its cached `slot` changes in place.
 */
class LiveFlight implements Flight {
  readonly route = null;
  /** Its last known MotionFrame slot, or -1; see `LiveFleetFrame.slotOf`. */
  slot = -1;
  readonly emergency: EmergencyCode | undefined;
  constructor(
    readonly icao24: string,
    readonly callsign: string,
    readonly meta: FlightMeta | undefined,
    readonly squawk: string | undefined,
    readonly source: LiveSource,
  ) {
    this.emergency = emergencyOf(squawk);
  }
  position(t: number): Position {
    return this.source.positionOf(this.icao24, t);
  }
  telemetry(t: number): Telemetry {
    return this.source.telemetryOf(this.icao24, t);
  }
}

function flightMeta(meta: LiveMeta | undefined): FlightMeta | undefined {
  if (!meta) return undefined;
  const out: FlightMeta = {};
  if (meta.type) out.model = meta.type;
  if (meta.from) out.from = meta.from;
  if (meta.to) out.to = meta.to;
  return Object.keys(out).length ? out : undefined;
}

const sameMeta = (a?: FlightMeta, b?: FlightMeta) =>
  a?.model === b?.model && a?.from === b?.from && a?.to === b?.to;

/**
 * A drawn position, copied out of slot i of a MotionFrame. Latitude and
 * longitude are computed on first read: the globe places aircraft from the
 * unit vector, so only the map, the cards and the chase view pay for them.
 */
class LivePosition implements Position {
  readonly unit: Vec3;
  readonly altitude: number;
  readonly heading: number;
  readonly speed: number;
  readonly opacity: number;
  readonly verticalRate: number;
  readonly phase: MotionPhase;
  #lat = NaN;
  #lon = NaN;

  constructor(
    f: MotionFrame,
    i: number,
    readonly altitudeKnown: boolean,
  ) {
    this.unit = [f.pos[i * 3], f.pos[i * 3 + 1], f.pos[i * 3 + 2]];
    this.altitude = Math.round(f.alt[i] * FEET_PER_METRE);
    this.heading = f.heading[i];
    this.speed = f.speed[i] * KNOTS_PER_MPS;
    this.opacity = f.opacity[i];
    this.verticalRate = f.vr[i] * FPM_PER_MPS;
    this.phase = MOTION_PHASES[f.phase[i]];
  }

  get lat(): number {
    if (Number.isNaN(this.#lat)) [this.#lat, this.#lon] = toLatLon(this.unit);
    return this.#lat;
  }

  get lon(): number {
    if (Number.isNaN(this.#lon)) [this.#lat, this.#lon] = toLatLon(this.unit);
    return this.#lon;
  }
}

/**
 * The FleetFrame of a live source: the model's MotionFrame arrays, and a slot
 * lookup that skips the id map while an aircraft keeps its slot.
 */
class LiveFleetFrame implements FleetFrame {
  private frame = new MotionFrame(new Map());
  constructor(private readonly source: LiveSource) {}

  get unit(): Float64Array {
    return this.frame.pos;
  }
  get altitudeM(): Float64Array {
    return this.frame.alt;
  }
  get heading(): Float64Array {
    return this.frame.heading;
  }
  get opacity(): Float64Array {
    return this.frame.opacity;
  }

  /** Points at this frame's buffers; they move when the fleet grows. */
  use(frame: MotionFrame): this {
    this.frame = frame;
    return this;
  }

  slotOf(flight: Flight): number | undefined {
    if (!(flight instanceof LiveFlight) || flight.source !== this.source)
      return undefined;
    const f = this.frame;
    let slot = flight.slot;
    // An id owns one slot while its track lives, so a match is current.
    if (slot < 0 || f.ids[slot] !== flight.icao24) {
      slot = f.indexOf(flight.icao24);
      if (slot < 0) return -1;
      flight.slot = slot;
    }
    return f.drawn[slot] === 1 ? slot : -1;
  }
}

export class LiveSource implements FlightSource {
  readonly label: string;
  readonly capabilities = { seek: false, speed: false };
  private model: MotionEngine;
  private mode: MotionMode = "main";
  private readonly clock: ClockOffset;
  private readonly store = new LiveStore();
  private readonly client: ApiClient;
  private readonly aircraft: AircraftDetailsCache;
  private readonly poller: LivePoller;
  private readonly byId = new Map<string, LiveFlight>();
  /** The rows with an emergency code, stale or not: few. See `frame`. */
  private emergencies: LiveRow[] = [];
  private list: readonly Flight[] = [];
  private readonly listeners = new Set<() => void>();
  private state: FeedState = {
    status: "connecting",
    // The contract requires this credit in every response.
    attribution: ["OpenSky Network"],
    ready: false,
  };
  /** The status of the last 200 response. */
  private serverStatus: FeedState["status"] = "connecting";
  private wanted: Focus = { bbox: null, sel: null };
  /** The area of the last response applied. */
  private loaded: BBox | null | undefined;
  private readonly fixedPollS: boolean;
  private frameT: number | undefined;
  private states: MotionFrame | undefined;
  /** `states` shows a hold, or the motion worker's frame from before its end. */
  private heldFrame = false;
  /** Server time less client time, as the last frame used it. */
  private clockOffsetS = 0;
  private readonly steps: PollSteps;
  private readonly publish: (state: FeedState) => void;
  private readonly drawStates: LivePorts["drawStates"];
  private readonly bulk = new LiveFleetFrame(this);
  /** The server time of the last poll applied. */
  private lastServerTime: number | undefined;
  /** Client wall clock, seconds. */
  private readonly now: () => number;
  /** The client time at which the last poll applied was received. */
  private appliedS: number | undefined;
  /** The server time of the last frame drawn. */
  private drawnServerNow: number | undefined;
  /**
   * After `resume()`, until the full snapshot is applied or client time
   * `untilS`: frames are drawn at server time `serverNow`, not later.
   */
  private hold: { serverNow: number; untilS: number } | undefined;
  /** Inside `frame`: tell listeners later; see `emit`. */
  private inFrame = false;
  private emitQueued = false;
  /** While paused: settles at `resume()`. */
  private paused: { until: Promise<void>; end: () => void } | undefined;

  constructor(options: LiveSourceOptions) {
    this.label = options.label;
    this.fixedPollS = options.fixedPollS ?? false;
    this.client = options.client;
    this.now = options.now ?? (() => Date.now() / 1000);
    this.aircraft = new AircraftDetailsCache({
      aircraft: (icao24) => this.whileShown(() => this.client.aircraft(icao24)),
    });
    const ports = (options.wrap ?? ((p) => p))({
      api: options.client,
      onPoll: (e) => this.onPoll(e),
      steps: {
        observeClock: (body, sentS, receivedS) =>
          this.clock.observe(body.server_time, receivedS, sentS),
        applyStore: (body) => this.store.apply(body),
        ingestModel: (change, serverTime) => {
          for (const id of change.removed) this.model.remove(id);
          for (const row of change.upserted)
            this.model.ingest(row.id, toSample(row), serverTime);
        },
        rebuild: () => this.rebuild(),
      },
      publish: (state) => {
        this.state = state;
        this.emit();
      },
      drawStates: (serverNow) => this.model.draw(serverNow),
      workerDraw: () => {},
    });
    this.model = this.startModel(options, ports.workerDraw);
    this.clock = new ClockOffset(this.model.config);
    this.steps = ports.steps;
    this.publish = ports.publish;
    this.drawStates = ports.drawStates;
    this.poller = new LivePoller(ports.api, () => this.wanted, ports.onPoll, {
      timing: {
        initialPollS: this.model.config.nextPollS,
        ...options.poller,
      },
      timer: options.timer,
      now: options.now,
    });
  }

  flights(): readonly Flight[] {
    return this.list;
  }

  /** Where the motion model runs now. */
  motionMode(): MotionMode {
    return this.mode;
  }

  /** The worker engine if `options` asks for one and it starts, else the main-thread model. */
  private startModel(
    options: LiveSourceOptions,
    onFrame: (drawMs: number) => void,
  ): MotionEngine {
    if (options.motionWorker)
      try {
        const engine = new WorkerMotion(options.motionWorker(), {
          config: options.motion,
          onFailure: (reason) => this.fallBack(reason),
          onFrame,
        });
        if (!engine.dead) {
          this.mode = "worker";
          return engine;
        }
      } catch (e) {
        console.warn(`Motion worker unavailable: ${(e as Error).message}`);
      }
    return new MotionModel(options.motion);
  }

  /**
   * The worker failed: run the model on the main thread from now on. It
   * starts from the last sample of each aircraft, so aircraft fade in again.
   */
  private fallBack(reason: string): void {
    console.warn(`Motion worker failed, using the main thread: ${reason}`);
    // During startModel, which then picks the main thread itself.
    if (this.model === undefined) return;
    const model = new MotionModel(this.model.config);
    if (this.lastServerTime !== undefined)
      for (const row of this.store.rows.values())
        model.ingest(row.id, toSample(row), this.lastServerTime);
    this.model = model;
    this.mode = "main";
    this.frameT = undefined;
  }

  /** The motion model's draw delay D: `nextPollS + marginS` unless `delayS` is set. */
  renderDelayS(): number {
    return this.model.delayS;
  }

  drawn(): DrawnState {
    const f = (this.states ??= new MotionFrame(new Map(), 0));
    // No time yet: the motion worker has not delivered its first frame.
    const atS = Number.isNaN(f.time) ? undefined : f.time;
    return {
      atS,
      behindS:
        atS === undefined
          ? this.renderDelayS()
          : // Not from the clock: each reading of it moves its correction on.
            this.now() + this.clockOffsetS - atS,
      // Without aircraft no frame is drawn, and nothing is held.
      held: !!this.hold || (this.heldFrame && this.store.rows.size > 0),
      position: (id) => this.positionIn(f, id),
      telemetry: (id) => this.telemetryIn(f, id),
    };
  }

  chaseDamping(): ChaseDamping {
    const { chasePosS, chaseAltS, chaseHeadingS } = this.model.config;
    return { chasePosS, chaseAltS, chaseHeadingS };
  }

  feed(): FeedState {
    return this.state;
  }

  coverage(): BBox | null | undefined {
    return this.loaded;
  }

  /**
   * Records the view. The request box changes only when the view leaves the
   * padded box asked for so far (see `nextRequestBox`); then, and when the
   * selection changes, the poller asks at once instead of at its next poll.
   */
  focus(focus: Focus): void {
    const bbox = nextRequestBox(this.wanted.bbox, focus.bbox);
    if (bbox === this.wanted.bbox && focus.sel === this.wanted.sel) return;
    this.wanted = { bbox, sel: focus.sel };
    this.poller.refresh();
  }

  /**
   * The page is hidden or left: no request starts until `resume()` (F-25),
   * and the server can give the session's slot to another page. Details and
   * history asked for meanwhile wait: any request would take a slot again.
   */
  pause(): void {
    if (!this.paused) {
      let end = () => {};
      const until = new Promise<void>((resolve) => (end = resolve));
      this.paused = { until, end };
    }
    this.poller.hide();
    this.client.release();
  }

  /**
   * The page is visible again. After `pause()`, the poller asks at once
   * (F-25). If no poll was applied for more than two poll intervals (the
   * device slept, or the browser stopped the tab), every track is older
   * than the motion model keeps one: the next frame would drop all aircraft,
   * and the selection with them (B-4). Instead the poller asks for a full
   * snapshot at once, and the aircraft stay where they were last drawn
   * until it is applied, for `staleRemoveS` at most.
   */
  resume(): void {
    const nowS = this.now();
    const { nextPollS, staleRemoveS } = this.model.config;
    if (
      this.appliedS !== undefined &&
      this.lastServerTime !== undefined &&
      nowS - this.appliedS > 2 * nextPollS
    ) {
      this.hold ??= {
        serverNow: this.drawnServerNow ?? this.lastServerTime,
        untilS: nowS + staleRemoveS,
      };
      this.heldFrame = true;
      this.poller.snapshot();
    }
    this.poller.show();
    this.paused?.end();
    this.paused = undefined;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.poller.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.poller.stop();
      this.client.release();
    };
  }

  details(icao24: string): Promise<DetailsResult> {
    // Asks again after the wait: the page can be hidden once more by then.
    if (this.paused) return this.paused.until.then(() => this.details(icao24));
    // With the callsign the feed reports now, so details fetched for an
    // earlier flight of this aircraft are looked up again.
    return this.aircraft.get(icao24, this.callsignNow(icao24));
  }

  trace(icao24: string): Promise<TraceResult> {
    return loadTrace(
      { trace: (id) => this.whileShown(() => this.client.trace(id)) },
      icao24,
    );
  }

  /**
   * Asks once the page is shown. If the page was hidden before the request
   * reached the server, asks again for the new session, twice at most.
   */
  private async whileShown<R extends { kind: string; code?: string }>(
    ask: () => Promise<R>,
  ): Promise<R> {
    for (let retries = 2; ; retries--) {
      while (this.paused) await this.paused.until;
      const result = await ask();
      const closed = this.listeners.size === 0;
      if (!sessionReleased(result) || closed || retries === 0) return result;
    }
  }

  loadedDetails(icao24: string): AircraftDetails | undefined {
    return this.aircraft.loaded(icao24, this.callsignNow(icao24));
  }

  /** The callsign the feed reports; empty if it has none, undefined if not in the feed. */
  private callsignNow(icao24: string): string | undefined {
    const row = this.store.rows.get(icao24);
    return row && (row.cs?.trim() ?? "");
  }

  /** Apply one poll result. Public for tests; the poller calls it. */
  onPoll(e: PollEvent): void {
    if (e.kind === "not-modified") {
      // Same data as before: restore its status after a failure.
      if (this.state.status === "error" || this.state.status === "capacity")
        this.publish({
          status: this.serverStatus,
          tier: this.state.tier,
          attribution: this.state.attribution,
          ready: this.state.ready,
        });
      return;
    }
    if (e.kind === "failure") {
      const r = e.result;
      const retry = `${Math.round(e.retryInS)} s`;
      if (atCapacity(r)) {
        this.publish({
          ...this.state,
          status: "capacity",
          message: `Please try again shortly. This page retries in ${retry}.`,
        });
        return;
      }
      const what =
        r.kind === "network"
          ? `Network error: ${r.message}`
          : r.code === "unknown"
            ? `Server error (HTTP ${r.status})`
            : `${r.message} (${r.code})`;
      this.publish({
        ...this.state,
        status: "error",
        message: `${what}. Retry in ${retry}.`,
      });
      return;
    }
    const body = e.body;
    this.steps.observeClock(body, e.sentS, e.receivedS);
    if (!this.fixedPollS) this.model.setNextPollS(body.next_poll_s);
    const change = this.steps.applyStore(body);
    this.steps.ingestModel(change, body.server_time);
    this.lastServerTime = body.server_time;
    this.appliedS = e.receivedS;
    this.loaded = e.bbox;
    if (body.full) this.release();
    this.frameT = undefined;
    this.serverStatus = body.status;
    this.state = {
      status: body.status,
      tier: body.tier,
      attribution: body.attribution.length
        ? body.attribution
        : this.state.attribution,
      ready: this.state.ready,
    };
    this.steps.rebuild();
    this.updateReady();
  }

  /**
   * Where aircraft `id` is drawn at time t (client wall clock minus the draw
   * delay). Every aircraft is evaluated at exactly t, so markers and the
   * chase view move every frame.
   */
  positionOf(id: string, t: number): Position {
    return this.positionIn(this.frame(t), id);
  }

  private positionIn(f: MotionFrame, id: string): Position {
    const i = f.indexOf(id);
    const row = this.store.rows.get(id);
    // The model draws a report without an altitude at the last known one, or 0.
    if (i >= 0) return new LivePosition(f, i, row?.alt !== null);
    // Not drawable yet (or any more): the last reported position, hidden.
    return {
      lon: row?.lon ?? 0,
      lat: row?.lat ?? 0,
      altitude: Math.round((row?.alt ?? 0) * FEET_PER_METRE),
      altitudeKnown: row?.alt != null,
      heading: row?.trk ?? 0,
      speed: row?.gs == null ? undefined : row.gs * KNOTS_PER_MPS,
      opacity: 0,
    };
  }

  /** Every aircraft at time t in bulk; see `FlightSource.fleetFrame`. */
  fleetFrame(t: number): FleetFrame {
    return this.bulk.use(this.frame(t));
  }

  /** What the feed reports about aircraft `id` at time t; missing values stay undefined. */
  telemetryOf(id: string, t: number): Telemetry {
    return this.telemetryIn(this.frame(t), id);
  }

  private telemetryIn(f: MotionFrame, id: string): Telemetry {
    const i = f.indexOf(id);
    const row = this.store.rows.get(id);
    if (!row) return {};
    const drawn = i >= 0;
    return {
      altitude:
        row.alt === null
          ? undefined
          : Math.round((drawn ? f.alt[i] : row.alt) * FEET_PER_METRE),
      onGround: row.gnd,
      speed:
        row.gs === null
          ? undefined
          : (drawn ? f.speed[i] : row.gs) * KNOTS_PER_MPS,
      track: row.trk === null ? undefined : drawn ? f.heading[i] : row.trk,
      verticalRate: row.vr === null ? undefined : row.vr * FPM_PER_MPS,
      positionSource: POSITION_SOURCES[row.src],
      stale: row.stale,
      motion: drawn
        ? MOTION_PHASES[f.phase[i]]
        : row.stale
          ? "stale"
          : undefined,
    };
  }

  /** Ends the hold, if any: time moves on to now. */
  private release(): void {
    if (!this.hold) return;
    this.hold = undefined;
    this.model.expire();
  }

  /** The model's draw states at time t, computed once per frame. */
  private frame(t: number): MotionFrame {
    // Every aircraft asks for the same t within one rendered frame: compute
    // once per t. A tolerance here would freeze motion between frames.
    if (t === this.frameT && this.states) return this.states;
    this.frameT = t;
    const clientNow = t + this.model.delayS;
    let serverNow = this.clock.serverNow(clientNow);
    this.clockOffsetS = serverNow - clientNow;
    if (this.hold) {
      // Waiting for the snapshot after a pause: time stands still.
      if (this.now() >= this.hold.untilS) this.release();
      else serverNow = Math.min(serverNow, this.hold.serverNow);
    }
    this.drawnServerNow = serverNow;
    // A worker that fails in this call still returns its old frame.
    const engine = this.model;
    this.states = this.drawStates(serverNow);
    this.heldFrame = !!this.hold || !engine.current;
    this.inFrame = true;
    try {
      // The model drops an aircraft once its stale fade ends, and an
      // emergency code goes out of date with its last report.
      let changed = this.emergencies.some(
        (row) => this.byId.get(row.id)?.squawk !== this.squawkOf(row),
      );
      for (const id of this.byId.keys())
        if (!this.model.has(id)) {
          this.store.rows.delete(id);
          this.store.meta.delete(id);
          changed = true;
        }
      if (changed) this.rebuild();
      this.updateReady();
    } finally {
      this.inFrame = false;
    }
    return this.states;
  }

  /**
   * Sets `ready` in the feed state: an up-to-date aircraft was drawn in the
   * last frame (visible, not stale), or the server reports current data and
   * there is no aircraft to draw.
   */
  private updateReady(): void {
    let fresh = false;
    const f = this.states;
    for (let i = 0; f && i < f.count; i++)
      if (f.drawn[i] && f.opacity[i] > 0 && f.phase[i] !== STALE) {
        fresh = true;
        break;
      }
    const empty =
      this.store.rows.size === 0 &&
      (this.state.status === "ok" || this.state.status === "degraded");
    const ready = fresh || empty;
    if (ready === this.state.ready) return;
    this.publish({ ...this.state, ready });
  }

  /** Rebuild the flight list from the store; keeps unchanged Flight objects. */
  private rebuild(): void {
    const next = new Map<string, LiveFlight>();
    this.emergencies = [];
    for (const row of this.store.rows.values()) {
      if (!this.model.has(row.id)) continue;
      next.set(row.id, this.flightFor(row));
      if (emergencyOf(row.sq)) this.emergencies.push(row);
    }
    const changed =
      next.size !== this.byId.size ||
      [...next].some(([id, f]) => this.byId.get(id) !== f);
    this.byId.clear();
    for (const [id, f] of next) this.byId.set(id, f);
    if (changed) this.list = [...next.values()];
    this.emit();
  }

  /**
   * The squawk of a row while its data is current. An emergency code also ends
   * when the aircraft is drawn as stale: the feed itself can have stopped.
   */
  private squawkOf(row: LiveRow): string | undefined {
    if (row.stale || row.sq === null) return undefined;
    if (emergencyOf(row.sq) && this.states) {
      const i = this.states.indexOf(row.id);
      if (i >= 0 && this.states.phase[i] === STALE) return undefined;
    }
    return row.sq;
  }

  private flightFor(row: LiveRow): LiveFlight {
    const callsign = row.cs?.trim() || row.id.toUpperCase();
    const meta = flightMeta(this.store.meta.get(row.id));
    const squawk = this.squawkOf(row);
    const old = this.byId.get(row.id);
    if (
      old &&
      old.callsign === callsign &&
      old.squawk === squawk &&
      sameMeta(old.meta, meta)
    )
      return old;
    return new LiveFlight(row.id, callsign, meta, squawk, this);
  }

  /**
   * Tells the listeners. Inside `frame` it waits for a microtask: a position
   * read can draw a frame, and the app may read positions where it must not
   * change its own state (a Svelte `$derived`).
   */
  private emit(): void {
    if (this.inFrame) {
      if (this.emitQueued) return;
      this.emitQueued = true;
      queueMicrotask(() => {
        this.emitQueued = false;
        this.emit();
      });
      return;
    }
    for (const listener of this.listeners) listener();
  }
}
