// Smoothing lab: synthetic flights → jittered whole-second samples → MotionModel → canvas.
// Dev only (`npm run lab`); the production build does not include this page.
import {
  ChaseSmoother,
  ClockOffset,
  MotionModel,
  fromLatLon,
  type ChasePose,
  angularDistance,
  drawDelayS,
  EARTH_RADIUS_M,
  type DrawState,
  type Vec3,
} from "../src/motion/index.ts";
import { TangentPlane } from "../src/motion/geo.ts";
import {
  syntheticFlight,
  type Leg,
  type SyntheticFlight,
} from "../src/motion/synthetic.ts";
import { parseLabParams } from "./params.ts";

const repeat = (legs: Leg[], times: number) =>
  Array.from({ length: times }, () => legs).flat();

const FLIGHTS: { name: string; flight: SyntheticFlight }[] = [
  {
    name: "straight",
    flight: syntheticFlight({
      lat: 45,
      lon: 7,
      heading: 60,
      speed: 240,
      legs: [],
      tailS: 7200,
    }),
  },
  {
    name: "holding (3°/s turns)",
    flight: syntheticFlight({
      lat: 46,
      lon: 8,
      heading: 0,
      speed: 120,
      legs: repeat([{ s: 60 }, { s: 60, turn: 3 }], 60),
    }),
  },
  {
    name: "S-turns (±2°/s)",
    flight: syntheticFlight({
      lat: 44,
      lon: 9,
      heading: 90,
      speed: 180,
      legs: repeat(
        [
          { s: 45, turn: 2 },
          { s: 45, turn: -2 },
        ],
        40,
      ),
    }),
  },
  {
    name: "climb, level, descend",
    flight: syntheticFlight({
      lat: 47,
      lon: 6,
      heading: 200,
      speed: 200,
      alt: 3000,
      legs: repeat(
        [{ s: 120, vs: 12 }, { s: 120 }, { s: 120, vs: -12 }, { s: 120 }],
        15,
      ),
    }),
  },
  {
    name: "accelerate and turn",
    flight: syntheticFlight({
      lat: 43,
      lon: 5,
      heading: 300,
      speed: 80,
      alt: 500,
      legs: repeat(
        [
          { s: 90, accel: 1.5, vs: 8 },
          { s: 60, turn: 1 },
          { s: 90, accel: -1.4 },
          { s: 60, turn: -1.5 },
        ],
        15,
      ),
    }),
  },
  {
    name: "antimeridian, gentle turn",
    flight: syntheticFlight({
      lat: 20,
      lon: 179.7,
      heading: 70,
      speed: 250,
      legs: repeat(
        [
          { s: 300, turn: 0.3 },
          { s: 300, turn: -0.3 },
        ],
        12,
      ),
    }),
  },
];

const { lab, config, unknown } = parseLabParams(location.search);
const D = drawDelayS(config);

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry(lab.seed);
const gauss = () =>
  Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());

interface Stats {
  errs: number[];
  altErrs: number[];
  jumps: number;
  phases: Record<string, number>;
}
interface Panel {
  name: string;
  flight: SyntheticFlight;
  ctx: CanvasRenderingContext2D;
  text: HTMLPreElement;
  trail: Vec3[];
  samples: Vec3[];
  last: { pos: Vec3; tau: number } | null;
  stats: Stats;
  state?: DrawState;
}

const grid = document.getElementById("grid")!;

/** One frame of the chase view: the model's drawn values and the smoothed ones. */
interface ChaseFrame {
  tau: number;
  /** Speed from the distance between consecutive frames, m/s. */
  rawSpeed: number;
  speed: number;
  rawAlt: number;
  alt: number;
  /** Heading of the aircraft minus heading of the camera, degrees. */
  lag: number;
}
const CHASE_WINDOW_S = 120;

const panels: Panel[] = FLIGHTS.map(({ name, flight }) => {
  const div = document.createElement("div");
  div.className = "panel";
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 480;
  const text = document.createElement("pre");
  div.append(canvas, text);
  grid.append(div);
  return {
    name,
    flight,
    ctx: canvas.getContext("2d")!,
    text,
    trail: [],
    samples: [],
    last: null,
    stats: { errs: [], altErrs: [], jumps: 0, phases: {} },
  };
});

document.getElementById("config")!.textContent = JSON.stringify(
  { lab, motion: config, drawDelayS: D, unknownParams: unknown },
  null,
  2,
);
const presets: [string, string][] = [
  ["default (30 s)", "?sample=30"],
  ["65 s", "?sample=65"],
  ["jittery 30 s", "?sample=30&jitter=6&age=8&noise=30"],
  ["dropouts", "?sample=30&dropout=0.3"],
  ["short delay", "?sample=30&delay=20"],
  ["no smoothing of errors", "?sample=30&jitter=6&age=8&decay=0.01"],
  ["10× speed", "?sample=30&speed=10"],
  ["chase: short delay", "?sample=30&delay=20&noise=40&chase=0"],
  ["chase: noisy climb", "?sample=30&noise=30&chase=3"],
  ["chase: slow altitude", "?sample=30&noise=30&chase=3&chaseAlt=6"],
];
document.getElementById("presets")!.innerHTML = presets
  .map(([label, q]) => `<a href="${q}">${label}</a>`)
  .join("");

// Server time starts at 0; the client clock is offset by `skew`.
const model = new MotionModel(config);

// Chase view: one aircraft through the chase smoother, as the app draws it in Chase.
const chaseIndex = Math.min(
  FLIGHTS.length - 1,
  Math.max(0, Math.round(lab.chase)),
);
const smoother = new ChaseSmoother(config);
const chaseFrames: ChaseFrame[] = [];
let chasePrev: { tau: number; raw: DrawState; pose: ChasePose } | null = null;
const chaseCanvas = document.getElementById("chase") as HTMLCanvasElement;
const chaseCtx = chaseCanvas.getContext("2d")!;
const chaseText = document.getElementById("chase-text")!;
document.getElementById("chase-name")!.textContent =
  `${FLIGHTS[chaseIndex].name} (?chase=${chaseIndex}) · chasePosS ${config.chasePosS} s · ` +
  `chaseAltS ${config.chaseAltS} s · chaseHeadingS ${config.chaseHeadingS} s`;

function chaseStep(s: DrawState | undefined, tau: number) {
  if (!s) {
    smoother.reset();
    chasePrev = null;
    return;
  }
  const dt = chasePrev ? tau - chasePrev.tau : 0;
  if (dt < 0) smoother.reset();
  const pose = smoother.step(
    {
      lat: s.lat,
      lon: s.lon,
      alt: s.alt,
      speed: s.speed,
      heading: s.heading,
      vr: s.vr,
      stale: s.phase === "stale",
    },
    dt,
  );
  if (chasePrev && dt > 0) {
    const dist = (a: { lat: number; lon: number }, b: typeof a) =>
      angularDistance(fromLatLon(a.lat, a.lon), fromLatLon(b.lat, b.lon)) *
      EARTH_RADIUS_M;
    chaseFrames.push({
      tau,
      rawSpeed: dist(s, chasePrev.raw) / dt,
      speed: dist(pose, chasePrev.pose) / dt,
      rawAlt: s.alt,
      alt: pose.alt,
      lag: ((pose.heading - pose.cameraHeading + 540) % 360) - 180,
    });
  }
  chasePrev = { tau, raw: s, pose };
  while (chaseFrames.length && chaseFrames[0].tau < tau - CHASE_WINDOW_S)
    chaseFrames.shift();
}

/** Largest frame-to-frame change and the vertical velocity sign changes. */
function chaseMetrics(xs: ChaseFrame[], key: "rawSpeed" | "speed") {
  let jump = 0;
  for (let i = 1; i < xs.length; i++)
    jump = Math.max(jump, Math.abs(xs[i][key] - xs[i - 1][key]));
  const altKey = key === "speed" ? "alt" : "rawAlt";
  let sign = 0;
  let flips = 0;
  for (let i = 1; i < xs.length; i++) {
    const v = (xs[i][altKey] - xs[i - 1][altKey]) / (xs[i].tau - xs[i - 1].tau);
    const sg = Math.abs(v) < 1e-3 ? 0 : Math.sign(v);
    if (sg === 0) continue;
    if (sign !== 0 && sg !== sign) flips++;
    sign = sg;
  }
  return { jump, flips };
}

function drawChase(tau: number, text: boolean) {
  const ctx = chaseCtx;
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, W, H);
  const xs = chaseFrames;
  if (xs.length < 2) return;
  const half = H / 2;
  const strip = (
    top: number,
    keys: ["rawSpeed" | "rawAlt", "speed" | "alt"],
    label: string,
  ) => {
    const all = xs.flatMap((x) => [x[keys[0]], x[keys[1]]]);
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    if (hi - lo < 10) {
      const mid = (hi + lo) / 2;
      lo = mid - 5;
      hi = mid + 5;
    }
    const x = (t: number) => W - ((tau - t) / CHASE_WINDOW_S) * W;
    const y = (v: number) =>
      top + 18 + (1 - (v - lo) / (hi - lo)) * (half - 28);
    for (const [key, colour, width] of [
      [keys[0], "#d29922", 1],
      [keys[1], "#3fb950", 2],
    ] as const) {
      ctx.strokeStyle = colour;
      ctx.lineWidth = width;
      ctx.beginPath();
      xs.forEach((f, i) =>
        i ? ctx.lineTo(x(f.tau), y(f[key])) : ctx.moveTo(x(f.tau), y(f[key])),
      );
      ctx.stroke();
    }
    ctx.fillStyle = "#8b949e";
    ctx.fillText(`${label}  ${lo.toFixed(0)} – ${hi.toFixed(0)}`, 6, top + 12);
  };
  ctx.font = "11px ui-monospace, monospace";
  strip(0, ["rawSpeed", "speed"], "speed per frame, m/s");
  strip(half, ["rawAlt", "alt"], "altitude, m");
  if (!text) return;
  const raw = chaseMetrics(xs, "rawSpeed");
  const smooth = chaseMetrics(xs, "speed");
  const last = xs[xs.length - 1];
  chaseText.textContent =
    `last ${CHASE_WINDOW_S} s · max speed change per frame: drawn ${raw.jump.toFixed(2)} m/s, ` +
    `chase ${smooth.jump.toFixed(2)} m/s · vertical reversals: drawn ${raw.flips}, chase ${smooth.flips}\n` +
    `now: speed ${last.speed.toFixed(1)} m/s (drawn ${last.rawSpeed.toFixed(1)}) · ` +
    `alt ${last.alt.toFixed(0)} m (drawn ${last.rawAlt.toFixed(0)}) · camera heading lag ${last.lag.toFixed(1)}°`;
}

const clock = new ClockOffset(config);
interface Pending {
  arrive: number;
  serverTime: number;
  rows: { i: number; t: number }[];
}
const pending: Pending[] = [];
let nextPoll = 0;
let sim = 0;
let lastWall: number | null = null;
let lastText = -Infinity;

function poll(at: number) {
  if (rand() < lab.dropout) return;
  const rows = panels.map((_, i) => ({
    i,
    t: Math.floor(at - rand() * lab.age),
  }));
  pending.push({ arrive: at + lab.latency, serverTime: Math.floor(at), rows });
}

function deliver(p: Pending, now: number) {
  for (const { i, t } of p.rows) {
    const s = panels[i].flight.sample(t);
    if (lab.noise > 0) {
      const k = 180 / Math.PI / EARTH_RADIUS_M;
      s.lat += gauss() * lab.noise * k;
      s.lon += (gauss() * lab.noise * k) / Math.cos((s.lat * Math.PI) / 180);
    }
    model.ingest(String(i), s, now);
    panels[i].samples.push(panels[i].flight.at(t).pos);
    if (panels[i].samples.length > 40) panels[i].samples.shift();
  }
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const fmt = (x: number) =>
  Number.isFinite(x) ? x.toFixed(0).padStart(6) : "     –";

function tick(wall: number) {
  const dt =
    lastWall === null
      ? 0
      : Math.min(0.25, (wall - lastWall) / 1000) * lab.speed;
  lastWall = wall;
  sim += dt;
  while (nextPoll <= sim) {
    poll(nextPoll + (rand() * 2 - 1) * lab.jitter);
    nextPoll += lab.sample;
  }
  pending.sort((a, b) => a.arrive - b.arrive);
  const arrived: Pending[] = [];
  while (pending.length && pending[0].arrive <= sim)
    arrived.push(pending.shift()!);
  for (const p of arrived) clock.observe(p.serverTime, p.arrive - lab.skew);
  const serverNow = clock.serverNow(sim - lab.skew);
  for (const p of arrived) deliver(p, serverNow);

  const tau = serverNow - D;
  const states = new Map(model.frame(serverNow).map((s) => [s.id, s]));
  panels.forEach((p, i) => update(p, states.get(String(i)), tau));
  chaseStep(states.get(String(chaseIndex)), tau);
  render(tau, wall - lastText > 250);
  drawChase(tau, wall - lastText > 250);
  if (wall - lastText > 250) lastText = wall;
  requestAnimationFrame(tick);
}

function update(p: Panel, s: DrawState | undefined, tau: number) {
  p.state = s;
  if (!s || tau < 0) return;
  const truth = p.flight.at(tau);
  const err = angularDistance(s.pos, truth.pos) * EARTH_RADIUS_M;
  p.stats.errs.push(err);
  p.stats.altErrs.push(Math.abs(s.alt - truth.alt));
  p.stats.phases[s.phase] = (p.stats.phases[s.phase] ?? 0) + 1;
  if (p.last && tau > p.last.tau) {
    const step = angularDistance(s.pos, p.last.pos) * EARTH_RADIUS_M;
    if (step > 1.5 * p.flight.maxSpeed * (tau - p.last.tau) + 5)
      p.stats.jumps++;
  }
  p.last = { pos: s.pos, tau };
  p.trail.push(s.pos);
  if (p.trail.length > 6000) p.trail.shift();
  for (const xs of [p.stats.errs, p.stats.altErrs])
    if (xs.length > 20_000) xs.splice(0, 10_000);
}

function render(tau: number, text: boolean) {
  let all: number[] = [];
  let jumps = 0;
  for (const p of panels) {
    draw(p, tau, text);
    all = all.concat(p.stats.errs);
    jumps += p.stats.jumps;
  }
  if (!text) return;
  document.getElementById("summary")!.innerHTML =
    `server t ${tau.toFixed(1)} s (draw time, D = ${D} s) · clock offset ${clock.offset.toFixed(2)} s · ` +
    `error all flights: mean ${fmt(all.reduce((a, b) => a + b, 0) / all.length)} m, p95 ${fmt(pct(all, 95))} m, ` +
    `max ${fmt(all.reduce((a, b) => Math.max(a, b), 0))} m · jumps (step > 1.5× speed) ${jumps}`;
}

function draw(p: Panel, tau: number, text: boolean) {
  const { ctx } = p;
  const W = ctx.canvas.width;
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, W, W);
  const centre = p.flight.at(Math.max(0, tau)).pos;
  const plane = new TangentPlane(centre);
  const px = (v: Vec3): [number, number] => {
    const [x, y] = plane.toPlane(v);
    return [W / 2 + x / lab.scale, W / 2 - y / lab.scale];
  };
  const path = (pts: Vec3[], colour: string) => {
    ctx.strokeStyle = colour;
    ctx.beginPath();
    pts.forEach((v, i) => (i ? ctx.lineTo(...px(v)) : ctx.moveTo(...px(v))));
    ctx.stroke();
  };
  const truthPts: Vec3[] = [];
  for (let t = Math.max(0, tau - 240); t <= tau + 60; t += 1)
    truthPts.push(p.flight.at(t).pos);
  ctx.lineWidth = 1;
  path(truthPts, "#6e7681");
  ctx.lineWidth = 2;
  path(p.trail.slice(-3000), "#3fb950");
  ctx.fillStyle = "#d29922";
  for (const v of p.samples) {
    const [x, y] = px(v);
    ctx.fillRect(x - 2.5, y - 2.5, 5, 5);
  }
  const [tx, ty] = px(centre);
  ctx.strokeStyle = "#c9d1d9";
  ctx.strokeRect(tx - 4, ty - 4, 8, 8);
  const s = p.state;
  if (s) {
    const [x, y] = px(s.pos);
    ctx.globalAlpha = Math.max(0.15, s.opacity);
    ctx.fillStyle =
      s.phase === "interpolated"
        ? "#3fb950"
        : s.phase === "predicted"
          ? "#58a6ff"
          : "#f85149";
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((s.heading * Math.PI) / 180);
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(6, 7);
    ctx.lineTo(-6, 7);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.globalAlpha = 1;
    if (s.ghost) {
      const [gx, gy] = px(s.ghost.pos);
      ctx.strokeStyle = "#f85149";
      ctx.globalAlpha = s.ghost.opacity;
      ctx.beginPath();
      ctx.arc(gx, gy, 8, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }
  if (!text) return;
  const e = p.stats.errs;
  const truth = p.flight.at(Math.max(0, tau));
  p.text.textContent =
    `${p.name}\n` +
    (s
      ? `phase ${s.phase.padEnd(12)} opacity ${s.opacity.toFixed(2)}  speed ${s.speed.toFixed(0)} m/s (true ${truth.gs.toFixed(0)})\n` +
        `heading ${s.heading.toFixed(1)}° (true ${truth.trk.toFixed(1)}°)  alt ${s.alt.toFixed(0)} m (true ${truth.alt.toFixed(0)})\n`
      : "not drawn\n\n") +
    `position error m: now ${fmt(e.at(-1) ?? NaN)}  mean ${fmt(e.reduce((a, b) => a + b, 0) / e.length)}  p95 ${fmt(pct(e, 95))}  max ${fmt(e.reduce((a, b) => Math.max(a, b), 0))}\n` +
    `altitude error m: p95 ${fmt(pct(p.stats.altErrs, 95))}  jumps ${p.stats.jumps}  frames ${JSON.stringify(p.stats.phases)}`;
}

requestAnimationFrame(tick);
