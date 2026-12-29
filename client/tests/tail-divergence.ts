// Measures the comet tail against the history line, for tail-divergence.test.ts.
// The flight is synthetic, so its true position is known at any time. The
// samples go through the app's own MotionModel, CometTail, routePlan and
// routeSegments; only the server's trail thinning is repeated here.
import type { AirPoint, Position, Route } from "../src/domain/flight.ts";
import type { Trace, TraceLeg } from "../src/domain/trace.ts";
import { CometTail } from "../src/features/comet-tail/tail.ts";
import { routePlan, routeSegments } from "../src/features/route-line/route.ts";
import { MotionModel, type MotionSample } from "../src/motion/model.ts";
import { joinPoints } from "../src/rendering/trace/path.ts";

/** 284 kt, the speed on the reported card. */
const SPEED_MPS = 146;
const ALT_M = 2863;
/** The draw time of every measurement; seconds of a synthetic clock. */
const NOW = 600;
/** The motion model's default draw delay. */
const DELAY_S = 35;
/** From a position report to the client. */
const LATENCY_S = 3;
const FRAME_S = 0.1;
const ID = "a87199";

/** A track of 215 degrees, with one turn at a constant rate. */
export interface FlightProfile {
  turnStart: number;
  turnEnd: number;
  /** Degrees a second; negative turns left. */
  rate: number;
}
export const STRAIGHT: FlightProfile = { turnStart: 0, turnEnd: 0, rate: 0 };
/** 60 degrees left at half standard rate, ending 10 s before NOW. */
export const TURN: FlightProfile = { turnStart: 550, turnEnd: 590, rate: -1.5 };

export interface Scenario {
  flight: FlightProfile;
  /** How long before NOW (in draw time) the history answer arrived. */
  snapshotAgeS: number;
  /** Seconds between position reports. Default 10, a focused region. */
  sampleS?: number;
  /** Reports with a time inside this range never arrive. */
  gapS?: readonly [number, number];
  /** The history provider's clock error: its times are this much too late. */
  historySkewS?: number;
  /** The history provider's position error, to the right of the first track. */
  historyOffsetM?: number;
}

export interface Divergence {
  /** Largest distance from a tail point to the drawn line behind it. */
  tailToLineM: number;
  /** Largest distance between the tail and the history line at equal times. */
  timeAlignedM: number;
  /** Largest distance from a tail point to the true path, any time. */
  tailToTruthM: number;
  /** History's last position time less the draw time when it arrived. */
  snapshotLeadS: number;
  /**
   * Drawn position to history position, both at the time the snapshot arrived.
   * No time passes between them: this is a disagreement, not a movement.
   */
  seamM: number;
}

type Xy = readonly [number, number];
const ORIGIN = { lon: -80.6, lat: 35.6 };
const M_PER_DEG = 111_195;
const COS = Math.cos((ORIGIN.lat * Math.PI) / 180);
const toLonLat = ([x, y]: Xy) => ({
  lon: ORIGIN.lon + x / (M_PER_DEG * COS),
  lat: ORIGIN.lat + y / M_PER_DEG,
});
const toXy = (p: { lon: number; lat: number }): Xy => [
  (p.lon - ORIGIN.lon) * M_PER_DEG * COS,
  (p.lat - ORIGIN.lat) * M_PER_DEG,
];
const dist = (a: Xy, b: Xy) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Distance from p to the segment ab. */
function toSegment(p: Xy, a: Xy, b: Xy): number {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const f = l2
    ? Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2))
    : 0;
  return dist(p, [a[0] + f * dx, a[1] + f * dy]);
}
const toLine = (p: Xy, line: readonly Xy[]) =>
  Math.min(...line.slice(1).map((b, i) => toSegment(p, line[i], b)));

/** The true track and position at each 0.1 s from 0 to NOW + 100. */
function truth(f: FlightProfile) {
  const points: Xy[] = [[0, 0]];
  const trackAt = (t: number) =>
    215 +
    f.rate * (Math.min(Math.max(t, f.turnStart), f.turnEnd) - f.turnStart);
  for (let i = 1; i <= (NOW + 100) * 10; i++) {
    const a = (trackAt((i - 0.5) / 10) * Math.PI) / 180;
    const [x, y] = points[i - 1];
    points.push([
      x + Math.sin(a) * SPEED_MPS * 0.1,
      y + Math.cos(a) * SPEED_MPS * 0.1,
    ]);
  }
  return { points, trackAt, at: (t: number) => points[Math.round(t * 10)] };
}

/**
 * The server's trail after thinning (server/src/live/trail.rs): a sample stays
 * 60 s or 5 degrees after the last kept one, and the newest always shows. The
 * altitude rule does not apply: this flight is level.
 */
function thin(samples: readonly MotionSample[]): MotionSample[] {
  const kept: MotionSample[] = [];
  samples.forEach((s, i) => {
    const last = kept[kept.length - 1];
    if (
      !last ||
      i === samples.length - 1 ||
      s.t - last.t >= 60 ||
      Math.abs(s.trk! - last.trk!) > 5
    )
      kept.push(s);
  });
  return kept;
}

/** The position at time t on straight lines between timed points. */
function timed(line: readonly { t: number; p: Xy }[], t: number): Xy {
  let i = 1;
  while (i < line.length - 1 && line[i].t < t) i++;
  const a = line[i - 1],
    b = line[i];
  const f = b.t === a.t ? 1 : (t - a.t) / (b.t - a.t);
  return [a.p[0] + (b.p[0] - a.p[0]) * f, a.p[1] + (b.p[1] - a.p[1]) * f];
}

const route: Route = {
  from: { code: "AAA", city: "A", point: [-78, 38] },
  to: { code: "CLT", city: "Charlotte", point: [-80.943, 35.214] },
};

export function measure(s: Scenario): Divergence {
  const path = truth(s.flight);
  const [gapFrom, gapTo] = s.gapS ?? [Infinity, -Infinity];
  const samples: MotionSample[] = [];
  for (let t = 0; t <= NOW + DELAY_S; t += s.sampleS ?? 10)
    if (t < gapFrom || t > gapTo)
      samples.push({
        t,
        ...toLonLat(path.at(t)),
        alt: ALT_M,
        gs: SPEED_MPS,
        trk: path.trackAt(t),
        vr: 0,
      });

  // The history answer: what the server knew then, thinned, one ongoing leg.
  const loadedAt = NOW - s.snapshotAgeS;
  const skew = s.historySkewS ?? 0;
  const stored = thin(
    samples.filter((p) => p.t + LATENCY_S <= loadedAt + DELAY_S),
  );
  const right = ((path.trackAt(0) + 90) * Math.PI) / 180;
  const offset = s.historyOffsetM ?? 0;
  const places = stored.map((p) => {
    const [x, y] = toXy(p);
    return toLonLat([
      x + Math.sin(right) * offset,
      y + Math.cos(right) * offset,
    ]);
  });
  const leg: TraceLeg = {
    start: stored[0].t,
    end: stored[stored.length - 1].t,
    ongoing: true,
    t: stored.map((p) => p.t + skew),
    lat: places.map((p) => p.lat),
    lon: places.map((p) => p.lon),
    alt: stored.map((p) => p.alt),
    gs: stored.map((p) => p.gs),
    trk: stored.map((p) => p.trk),
    gnd: stored.map(() => false),
  };
  const trace: Trace = {
    icao24: ID,
    serverTime: loadedAt + DELAY_S,
    fetchedAt: loadedAt + DELAY_S,
    staleReason: null,
    sources: [],
    attribution: [],
    legs: [leg],
  };
  const plan = routePlan({
    icao24: ID,
    route,
    trace: { kind: "found", trace },
    tracked: false,
  })!;

  // Draw every frame, as the scene does.
  const model = new MotionModel();
  const tail = new CometTail();
  let next = 0;
  let drawn!: Position;
  let atLoad: AirPoint | undefined;
  for (let i = 0; i <= NOW / FRAME_S; i++) {
    const t = i * FRAME_S;
    const serverNow = t + DELAY_S;
    for (; samples[next]?.t + LATENCY_S <= serverNow; next++)
      model.ingest(ID, samples[next], serverNow);
    const [d] = model.frame(serverNow);
    if (!d) continue;
    drawn = {
      lon: d.lon,
      lat: d.lat,
      altitude: d.alt / 0.3048,
      heading: d.heading,
      opacity: d.opacity,
      phase: d.phase,
    };
    tail.record(ID, t, drawn);
    if (!atLoad && t >= loadedAt - 1e-6) atLoad = drawn;
  }

  const { behind } = routeSegments(plan, drawn);
  const line = [...plan.flown!, ...joinPoints(behind!.from, behind!.to)].map(
    toXy,
  );
  const history = leg.t.map((t, i) => ({
    t,
    p: toXy({ lon: leg.lon[i], lat: leg.lat[i] }),
  }));
  const end = history[history.length - 1];
  const withJoin =
    end.t < NOW ? [...history, { t: NOW, p: toXy(drawn) }] : history;
  const vertices = tail.runs().flat();
  const worst = (f: (p: Xy, t: number) => number) =>
    Math.max(...vertices.map((v) => f(toXy(v), v.t)));
  const nearby = path.points.slice((NOW - 90) * 10, (NOW + 60) * 10);
  return {
    tailToLineM: worst((p) => toLine(p, line)),
    timeAlignedM: worst((p, t) => dist(p, timed(withJoin, t))),
    tailToTruthM: worst((p) => toLine(p, nearby)),
    snapshotLeadS: end.t - loadedAt,
    seamM: dist(toXy(atLoad!), timed(history, loadedAt)),
  };
}
