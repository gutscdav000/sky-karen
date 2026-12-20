// A seeded, deterministic synthetic fleet for the benchmark feed and the
// golden motion test. Aircraft i is the same for every fleet size and on every
// device: it depends only on the seed and i. The math is its own (spherical
// trigonometry, 1 s steps), not the motion model's, so optimizing
// `src/motion/` never changes the benchmark's input. Pure: no I/O, no DOM.

/** Where the region, map and chase phases look: Frankfurt. */
export const BENCH_REGION = { lon: 8.57, lat: 50.03 } as const;

/** Busy airports: most aircraft start near one of them. */
const HUBS: readonly [number, number][] = [
  [8.57, 50.03], // FRA
  [-0.45, 51.47], // LHR
  [2.55, 49.01], // CDG
  [4.76, 52.31], // AMS
  [-73.78, 40.64], // JFK
  [-84.43, 33.64], // ATL
  [-87.9, 41.98], // ORD
  [-118.41, 33.94], // LAX
  [-97.04, 32.9], // DFW
  [55.36, 25.25], // DXB
  [103.99, 1.36], // SIN
  [139.78, 35.55], // HND
  [116.6, 40.08], // PEK
  [121.81, 31.14], // PVG
  [113.92, 22.31], // HKG
  [151.18, -33.95], // SYD
  [-46.47, -23.43], // GRU
  [28.24, -26.14], // JNB
  [77.1, 28.56], // DEL
  [28.81, 40.98], // IST
];
const TYPES = ["A320", "B738", "A21N", "B77W", "A359", "E190", "B789", "A333"];

const D2R = Math.PI / 180;
const R = 6_371_000;

/** mulberry32: a small, fast, seeded generator of numbers in [0, 1). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How aircraft i flies; drawn once from the seed. */
interface Spec {
  id: string;
  callsign: string;
  type: string;
  ground: boolean;
  lat: number;
  lon: number;
  heading: number;
  /** Mean ground speed, m/s, and the amplitude and period of its change. */
  gs: number;
  gsAmp: number;
  gsPeriodS: number;
  /** Mean altitude, m, and the amplitude and period of its change. */
  alt: number;
  altAmp: number;
  altPeriodS: number;
  /** Turn rate, °/s, applied for turnS seconds of every cycleS seconds. */
  turn: number;
  turnS: number;
  cycleS: number;
  /** Reports once every `every` snapshots (with offset `slot`), `ageS` before the snapshot. */
  every: number;
  slot: number;
  ageS: number;
}

/** One position report, in the units of the /live contract (m, m/s, °). */
export interface FleetReport {
  /** Seconds since the feed started; whole seconds. */
  t: number;
  lat: number;
  lon: number;
  /** Null on the ground. */
  alt: number | null;
  gs: number;
  trk: number;
  vr: number;
  gnd: boolean;
}

interface State {
  t: number;
  lat: number;
  lon: number;
  heading: number;
}

function spec(seed: number, i: number): Spec {
  const rnd = random(Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) + i * 0x27d4eb2d);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const id = (0xb00000 + i).toString(16);
  const ground = i > 0 && rnd() < 0.03;
  let lat: number, lon: number;
  if (i === 0) {
    // The chased aircraft: cruising just west of the region, heading east.
    [lon, lat] = [BENCH_REGION.lon - 0.6, BENCH_REGION.lat];
  } else if (rnd() < 0.7) {
    const [hubLon, hubLat] = pick(HUBS);
    const spread = ground ? 0.05 : 6;
    lat = Math.max(-75, Math.min(75, hubLat + (rnd() + rnd() - 1) * spread));
    lon = hubLon + (rnd() + rnd() - 1) * spread * 1.5;
  } else {
    lat = Math.asin((rnd() * 2 - 1) * Math.sin(75 * D2R)) / D2R;
    lon = rnd() * 360 - 180;
  }
  const r = rnd();
  return {
    id,
    callsign: `BEN${i}`.slice(0, 8),
    type: pick(TYPES),
    ground,
    lat,
    lon: ((lon + 540) % 360) - 180,
    heading: i === 0 ? 90 : rnd() * 360,
    gs: ground ? 3 + rnd() * 6 : i === 0 ? 230 : 120 + rnd() * 140,
    gsAmp: ground ? 0 : rnd() * 15,
    gsPeriodS: 120 + rnd() * 480,
    alt: ground ? 0 : i === 0 ? 10_500 : 1_500 + rnd() * 10_500,
    altAmp: ground ? 0 : rnd() < 0.4 ? 300 + rnd() * 1_200 : 0,
    altPeriodS: 300 + rnd() * 900,
    turn: ground ? 0 : (rnd() < 0.5 ? -1 : 1) * (0.3 + rnd() * 2.7),
    turnS: 10 + Math.floor(rnd() * 50),
    cycleS: 90 + Math.floor(rnd() * 300),
    every: r < 0.8 ? 1 : r < 0.95 ? 2 : 3,
    slot: Math.floor(rnd() * 3),
    ageS: Math.floor(rnd() * 5),
  };
}

/** Moves `s` one second along its great circle, turning as its spec says. */
function step(p: Spec, s: State): void {
  const turning = s.t % p.cycleS < p.turnS;
  const heading = (s.heading + (turning ? p.turn : 0)) * D2R;
  const d = groundSpeed(p, s.t) / R;
  const lat1 = s.lat * D2R,
    lon1 = s.lon * D2R;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) +
      Math.cos(lat1) * Math.sin(d) * Math.cos(heading),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(heading) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
    );
  // The heading on arrival: the reverse of the bearing back to the start.
  const back = Math.atan2(
    Math.sin(lon1 - lon2) * Math.cos(lat1),
    Math.cos(lat2) * Math.sin(lat1) -
      Math.sin(lat2) * Math.cos(lat1) * Math.cos(lon1 - lon2),
  );
  s.lat = lat2 / D2R;
  s.lon = ((((lon2 / D2R + 540) % 360) + 360) % 360) - 180;
  s.heading = d === 0 ? s.heading : (back / D2R + 180 + 360) % 360;
  s.t++;
}

function groundSpeed(p: Spec, t: number): number {
  return p.gs + p.gsAmp * Math.sin((2 * Math.PI * t) / p.gsPeriodS);
}

const round = (x: number, digits: number) =>
  Math.round(x * 10 ** digits) / 10 ** digits;

/**
 * The aircraft of one seed. Reports come from 1 s integration steps, so
 * aircraft i at time t is the same whatever was asked before; ask for
 * non-decreasing times per aircraft, or it starts again from t = 0.
 */
export class SyntheticFleet {
  private readonly specs: Spec[] = [];
  private readonly states: State[] = [];

  constructor(readonly seed: number) {}

  private spec(i: number): Spec {
    while (this.specs.length <= i)
      this.specs.push(spec(this.seed, this.specs.length));
    return this.specs[i];
  }

  id(i: number): string {
    return this.spec(i).id;
  }
  callsign(i: number): string {
    return this.spec(i).callsign;
  }
  type(i: number): string {
    return this.spec(i).type;
  }

  /**
   * The time of aircraft i's latest report in snapshot `n` (taken at
   * n × pollS seconds). Every aircraft is in the first snapshot.
   */
  reportTime(i: number, n: number, pollS: number): number {
    const p = this.spec(i);
    // The latest snapshot at or before n in which this aircraft reports.
    const k = n - ((((n - p.slot) % p.every) + p.every) % p.every);
    return Math.max(0, k * pollS - p.ageS);
  }

  /** Aircraft i at whole second t ≥ 0. */
  report(i: number, t: number): FleetReport {
    const p = this.spec(i);
    let s = this.states[i];
    if (!s || s.t > t)
      s = this.states[i] = {
        t: 0,
        lat: p.lat,
        lon: p.lon,
        heading: p.heading,
      };
    while (s.t < t) step(p, s);
    const phase = (2 * Math.PI * t) / p.altPeriodS;
    const alt = p.alt + p.altAmp * Math.sin(phase);
    const vr = ((p.altAmp * 2 * Math.PI) / p.altPeriodS) * Math.cos(phase);
    return {
      t,
      lat: round(s.lat, 5),
      lon: round(s.lon, 5),
      alt: p.ground ? null : round(alt, 1),
      gs: round(groundSpeed(p, t), 2),
      trk: round(s.heading, 1),
      vr: p.ground ? 0 : round(vr, 2),
      gnd: p.ground,
    };
  }
}
