import { expect, test } from "vitest";
import { PerspectiveCamera, Vector3 } from "three";
import type { Flight } from "../src/domain/flight.ts";
import { earthPoint } from "../src/rendering/camera/orbit.ts";
import { createFleet } from "../src/rendering/aircraft/fleet.ts";
import { GlobeJets } from "../src/rendering/aircraft/globe-jets.ts";
import {
  SETTLE_MS,
  type ThinMode,
} from "../src/rendering/aircraft/thinning.ts";
import { globeHeight } from "../src/rendering/height.ts";

const WIDTH = 1280,
  HEIGHT = 800;
/** The globe's jet size at this height, in CSS pixels. */
const JET = 20;

function camera(lon: number, lat: number, range: number) {
  const c = new PerspectiveCamera(42, WIDTH / HEIGHT, 0.001, 100);
  c.position.copy(earthPoint([lon, lat]).multiplyScalar(range));
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  c.updateProjectionMatrix();
  return c;
}

/** Dense traffic over Europe at random places, the same in every run. */
function traffic(n: number): Flight[] {
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  return Array.from({ length: n }, (_, i) => {
    const position = {
      lon: -10 + 40 * random(),
      lat: 36 + 24 * random(),
      altitude: 30000,
      heading: 360 * random(),
    };
    return {
      icao24: (0x400000 + i).toString(16),
      callsign: "",
      position: () => position,
    };
  });
}

/** One frame: the aircraft shown, and how many sit on another's icon. */
function frame(
  jets: GlobeJets,
  fleet: ReturnType<typeof createFleet>,
  view: PerspectiveCamera,
) {
  const m = jets.place(fleet, view, WIDTH, HEIGHT);
  const shown = new Set<Flight>();
  const xy: number[] = [];
  const p = new Vector3();
  const a = fleet.mesh.instanceMatrix.array;
  for (let i = 0; i < m; i++) {
    shown.add(jets.picked(i)!);
    p.set(a[i * 16 + 12], a[i * 16 + 13], a[i * 16 + 14]).project(view);
    xy.push(((p.x + 1) / 2) * WIDTH, ((1 - p.y) / 2) * HEIGHT);
  }
  let overlapping = 0;
  for (let i = 0; i < m; i++)
    for (let j = 0; j < m; j++)
      if (
        i !== j &&
        Math.hypot(xy[2 * i] - xy[2 * j], xy[2 * i + 1] - xy[2 * j + 1]) <
          JET / 2
      ) {
        overlapping++;
        break;
      }
  return { shown, overlapping };
}

/**
 * Pan, zoom in and zoom out by small steps 16 ms apart, then rest. Returns
 * the share of shown aircraft lost per step (mean and worst), the share
 * whose centre is within half a jet of another ("overlap", worst), and the
 * counts at the start, at the end of the motion and at rest.
 */
function gesture(mode: ThinMode) {
  let now = 0;
  const list = traffic(4000);
  const jets = new GlobeJets(mode, () => now);
  const fleet = createFleet(list.length);
  jets.convert(list, undefined, 0, globeHeight);
  const views = [
    ...Array.from({ length: 30 }, (_, k) => camera(10 + k * 0.05, 48, 2.2)),
    ...Array.from({ length: 30 }, (_, k) => camera(11.5, 48, 2.2 - k * 0.01)),
    ...Array.from({ length: 30 }, (_, k) => camera(11.5, 48, 1.9 + k * 0.01)),
  ];
  let before = frame(jets, fleet, views[0]);
  const start = before.shown.size;
  // Start at rest.
  now += SETTLE_MS + 1;
  before = frame(jets, fleet, views[0]);
  const lost: number[] = [];
  let overlap = 0;
  for (const view of views.slice(1)) {
    now += 16;
    const next = frame(jets, fleet, view);
    let gone = 0;
    for (const f of before.shown) if (!next.shown.has(f)) gone++;
    lost.push(gone / before.shown.size);
    overlap = Math.max(overlap, next.overlapping / next.shown.size);
    before = next;
  }
  const last = views[views.length - 1];
  now += SETTLE_MS + 1;
  const rest = frame(jets, fleet, last);
  let settleLost = 0;
  for (const f of before.shown) if (!rest.shown.has(f)) settleLost++;
  return {
    start,
    moving: before.shown.size,
    rest: rest.shown.size,
    meanLost: lost.reduce((s, x) => s + x, 0) / lost.length,
    worstLost: Math.max(...lost),
    settleLost: settleLost / before.shown.size,
    overlap,
    restOverlap: rest.overlapping / rest.shown.size,
  };
}

// Measured on this traffic (4,000 aircraft, 90 steps):
//          lost/step mean, worst   overlap   shown
// cells    9.6%, 17%                18%       ~305
// rank     0.6%, 4%                 21-29%    ~135
// freeze   0% moving; 27% on rest   13-15%    ~305
test("cells, the default, swaps aircraft as the camera moves", () => {
  const r = gesture("cells");
  expect(r.start).toBeGreaterThan(200);
  // The flicker that `rank` and `freeze` exist to fix.
  expect(r.meanLost).toBeGreaterThan(0.05);
  expect(r.overlap).toBeLessThan(0.25);
});

test("rank keeps almost the same aircraft as the camera moves", () => {
  const r = gesture("rank");
  expect(r.start).toBeGreaterThan(80);
  expect(r.meanLost).toBeLessThan(0.02);
  // Blended tile sizes: no zoom step swaps many aircraft at once.
  expect(r.worstLost).toBeLessThan(0.08);
  expect(r.overlap).toBeLessThan(0.35);
});

test("freeze keeps the same aircraft until the camera rests", () => {
  const r = gesture("freeze");
  expect(r.meanLost).toBe(0);
  expect(r.moving).toBe(r.start);
  // At rest it thins again, as `cells`.
  expect(r.restOverlap).toBeLessThan(0.25);
  expect(r.rest).toBeGreaterThan(200);
});
