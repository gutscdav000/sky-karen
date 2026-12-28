import type {
  AircraftDetails,
  DetailsResult,
  FleetFrame,
  Flight,
  Position,
  Telemetry,
} from "./flight.ts";
import type { TraceResult } from "./trace.ts";

/** What the playback controls may do with a source. */
export interface SourceCapabilities {
  /** The clock can jump to any time of day. */
  seek: boolean;
  /** The clock can run faster than real time. */
  speed: boolean;
}

/** A geographic box: west, south, east, north, in degrees; west < east. */
export type BBox = readonly [number, number, number, number];

/** What a live source should request next. */
export interface Focus {
  /** The area in view, or null for the whole world. */
  bbox: BBox | null;
  /** The ICAO 24-bit address of the selected aircraft, or null. */
  sel: string | null;
}

/** The state of a live data feed, for the status badge and attribution. */
export interface FeedState {
  /**
   * `connecting` until the first response; `ok`, `degraded` and `stale` as the
   * server reports; `error` while requests fail (old aircraft fade out).
   */
  status: "connecting" | "ok" | "degraded" | "stale" | "error";
  /**
   * The server's credit governor tier from the last response. `reduced` and
   * `low` mean slower polling to save credits, which is not a failure.
   * Undefined until the first response.
   */
  tier?: "full" | "reduced" | "low" | "exhausted" | "not_started";
  /** Data sources that the app must credit while it shows this data. */
  attribution: readonly string[];
  /** A short text for the last failure, if status is `error`. */
  message?: string;
  /**
   * Live sources: true while up-to-date aircraft are drawn, or the server
   * reports current data with no aircraft in view. Until then (connecting,
   * the server waking, a stale snapshot) the app shows a loading overlay.
   */
  ready?: boolean;
}

/**
 * The last drawn frame, as it was drawn, and how it relates to real time.
 * Reading it draws nothing, so it changes neither the motion nor a request.
 */
export interface DrawnState {
  /**
   * The time the aircraft are drawn at, Unix seconds by the server's clock:
   * the client's clock can be wrong. Undefined before the first frame.
   */
  atS: number | undefined;
  /**
   * Seconds from the time the aircraft are drawn at to real time. It differs
   * from `renderDelayS()` while the delay moves to a new poll interval, and
   * while positions are held.
   */
  behindS: number;
  /** After a long pause: the last positions stand still until new ones are drawn. */
  held: boolean;
  /** Opacity 0 if the aircraft was not drawn. */
  position(icao24: string): Position;
  telemetry(icao24: string): Telemetry;
}

/** Time constants, in seconds, of the chase view's display smoothing. */
export interface ChaseDamping {
  /** Position follower. */
  chasePosS: number;
  /** Altitude follower; longer than the position one. */
  chaseAltS: number;
  /** Camera heading behind the aircraft. */
  chaseHeadingS: number;
}

/**
 * A provider of flights: the simulator today, a live feed later. The app reads
 * the current list with flights() and calls it again after each update.
 */
/** The newest report of one aircraft, as received: not smoothed or delayed. */
export interface AircraftReport {
  icao24: string;
  /** Missing if the aircraft sent none. */
  callsign?: string;
  /** When the position was measured, Unix seconds. */
  t: number;
  lat: number;
  lon: number;
  onGround: boolean;
  /** Ground speed in knots, if reported. */
  speedKt?: number;
}

/** An update of a feed with reports: its epoch and the server's clock. */
export interface ReportStamp {
  /** Grows with each update; a smaller one means the server started again. */
  epoch: number;
  /** Unix seconds. */
  serverTime: number;
}

/** The answer to `FlightSource.followed`. */
export type FollowedResult =
  | ({
      kind: "found";
      /** Those of the asked aircraft that the server knows. */
      reports: AircraftReport[];
      /** Seconds to wait before the next request. */
      nextPollS: number;
    } & ReportStamp)
  /** The answer to an empty list. */
  | { kind: "released" }
  | { kind: "unavailable"; retryAfterS?: number };

export interface FlightSource {
  /** A short name for the header, such as "Simulation". */
  readonly label: string;
  readonly capabilities: SourceCapabilities;
  /**
   * Live sources only: how far behind real time aircraft are drawn, in
   * seconds. It may change when the poll interval changes.
   */
  renderDelayS?(): number;
  /** Live sources only: the last drawn frame. */
  drawn?(): DrawnState;
  /**
   * Live sources only: smooth the chased aircraft with these time constants.
   * Without it, the chase view draws position(t) as it is.
   */
  chaseDamping?(): ChaseDamping;
  /** Live sources only: the feed state. */
  feed?(): FeedState;
  /**
   * Live sources only: the view and selection to request next. Cheap; the app
   * may call it every frame.
   */
  focus?(focus: Focus): void;
  /**
   * Live sources only: look up the static details of one aircraft. A source
   * caches the answer, so calling again for the same address is cheap.
   */
  details?(icao24: string): Promise<DetailsResult>;
  /**
   * Live sources with a history provider only: the stored positions of one
   * aircraft over about the last 24 hours. Each call makes a request.
   */
  trace?(icao24: string): Promise<TraceResult>;
  /**
   * Live sources only: details already loaded, without a request. The route is
   * null if it may belong to an earlier flight of the aircraft.
   */
  loadedDetails?(icao24: string): AircraftDetails | undefined;
  /**
   * Live sources only: every aircraft at time t in bulk, for the globe's
   * markers. Same values as `position(t)` of each flight.
   */
  fleetFrame?(t: number): FleetFrame;
  /**
   * Live sources only: the area the loaded aircraft come from, null for the
   * whole world, or undefined before the first data.
   */
  coverage?(): BBox | null | undefined;
  /**
   * Live sources only: the newest report of an aircraft in the feed's area,
   * and the update it came with. No request.
   */
  report?(icao24: string): AircraftReport | undefined;
  /** Undefined before the first data. */
  reportStamp?(): ReportStamp | undefined;
  /**
   * Live sources only: asks the server for the newest report of these
   * aircraft (at most 5), wherever they are. It keeps them up to date for
   * this page until `nextPollS` has long passed, or an empty list is sent.
   */
  followed?(ids: readonly string[]): Promise<FollowedResult>;
  /** Live sources only: the page is hidden; make no requests until `resume()`. */
  pause?(): void;
  /**
   * Live sources only: the page is visible again, perhaps after a long
   * pause. The source asks at once if it was paused, and gets fresh data at
   * once if its data is old.
   */
  resume?(): void;
  /** Live sources only: where the motion model runs, `main` or `worker`. */
  motionMode?(): "main" | "worker";
  /** The current flights. The array is replaced, not mutated, on update. */
  flights(): readonly Flight[];
  /**
   * Call listener after each change to flights(). Returns a function that
   * stops the calls. A source may start its work on the first subscriber.
   */
  subscribe(listener: () => void): () => void;
}
