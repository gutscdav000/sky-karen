// The globe's aircraft markers, drawn in two passes per frame (the `convert`
// and `instances` stages of `SceneSteps`). Pass 1 turns each aircraft into a
// globe point, heading and opacity in flat arrays. Pass 2 culls, thins (see
// thinning.ts) and writes the instance matrices. Neither pass
// allocates per aircraft. A live source's FleetFrame is read straight from its
// arrays; other flights (the simulation, a scrubbed aircraft) go through
// `Flight.position`.
import { MathUtils, Matrix4, Vector3, type PerspectiveCamera } from "three";
import type { FleetFrame, Flight } from "../../domain/flight.ts";
import { FEET_PER_METRE } from "../../domain/earth.ts";
import { altitudeLift, positionPoint } from "../camera/orbit.ts";
import type { Fleet } from "./fleet.ts";
import { Thinning, type ThinMode } from "./thinning.ts";

const RAD = Math.PI / 180;

export class GlobeJets {
  // Pass 1's output, one entry per kept aircraft, reused every frame.
  private count = 0;
  private flights: Flight[] = [];
  /** Globe points: x, y, z each. */
  private points = new Float64Array(0);
  /** Radians clockwise from north. */
  private headings = new Float64Array(0);
  private opacities = new Float64Array(0);
  // Pass 2's output: the aircraft drawn as each instance, for picking.
  private shown: Flight[] = [];
  private shownCount = 0;
  /** `rank`: longitude and latitude of each kept aircraft, in degrees. */
  private lonLat = new Float64Array(0);
  private readonly thin: Thinning<Flight>;
  private readonly viewProjection = new Matrix4();
  private readonly point = new Vector3();

  constructor(mode: ThinMode = "cells", now?: () => number) {
    this.thin = new Thinning<Flight>(mode, now);
  }

  /** Forget the kept aircraft: the next `place` draws none. */
  clear(): void {
    this.count = 0;
  }

  /**
   * Pass 1: each aircraft of `list` except `skip` at time t, as a globe point
   * with its altitude scaled by `heightScale`. Aircraft with zero opacity are
   * dropped. `frame`, if given, supplies its own flights' values.
   */
  convert(
    list: readonly Flight[],
    skip: Flight | undefined,
    t: number,
    heightScale: number,
    frame?: FleetFrame,
  ): void {
    this.reserve(list.length);
    const { points, headings, opacities, flights, point } = this;
    // Read the arrays once: the frame's getters stay out of the loop.
    const unit = frame?.unit,
      altitude = frame?.altitudeM,
      heading = frame?.heading,
      opacity = frame?.opacity;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (f === skip) continue;
      const slot = frame ? frame.slotOf(f) : undefined;
      const k = n * 3;
      if (slot !== undefined) {
        if (slot < 0 || !(opacity![slot] > 0)) continue;
        // As positionPoint: whole feet, then globePoint's axis swap.
        const lift = altitudeLift(
          Math.round(altitude![slot] * FEET_PER_METRE),
          heightScale,
        );
        const u = slot * 3;
        points[k] = unit![u] * lift;
        points[k + 1] = unit![u + 2] * lift;
        points[k + 2] = -unit![u + 1] * lift;
        headings[n] = heading![slot] * RAD;
        opacities[n] = opacity![slot];
      } else {
        const there = f.position(t);
        // Live aircraft fade in when they appear and out when their data is stale.
        const alpha = there.opacity ?? 1;
        if (alpha <= 0) continue;
        positionPoint(there, heightScale, point);
        points[k] = point.x;
        points[k + 1] = point.y;
        points[k + 2] = point.z;
        headings[n] = there.heading * RAD;
        opacities[n] = alpha;
      }
      flights[n++] = f;
    }
    this.count = n;
  }

  /**
   * Pass 2: cull what `convert` kept to the screen of `camera` (`width` by
   * `height` CSS pixels) and the near side of the globe, thin them (see
   * `Thinning`), and pose each as an instance of `fleet`, the same size on screen at any distance. Returns
   * the instance count.
   */
  place(
    fleet: Fleet,
    camera: PerspectiveCamera,
    width: number,
    height: number,
  ): number {
    const n = this.count;
    const { points, headings, opacities, flights, shown, thin } = this;
    const e = this.viewProjection.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    ).elements;
    const { x: cx, y: cy, z: cz } = camera.position;
    const size = MathUtils.clamp(height * 0.025, 18, 30);
    const cell = size * 2.6;
    // World units per pixel at unit distance, times the jet's pixel size.
    const scale =
      ((2 * Math.tan(MathUtils.degToRad(camera.fov / 2))) / height) * size;
    const order = thin.begin(flights, n, e);
    if (thin.mode === "rank") this.rankTiles(camera, height, cell / 2);
    let m = 0;
    for (let k = 0; k < n; k++) {
      const i = order[k];
      const x = points[i * 3],
        y = points[i * 3 + 1],
        z = points[i * 3 + 2];
      // Vector3.project: clip space, then the perspective divide.
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      const px = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w,
        py = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w,
        pz = (e[2] * x + e[6] * y + e[10] * z + e[14]) / w;
      if (Math.abs(px) > 1.05 || Math.abs(py) > 1.05 || Math.abs(pz) > 1)
        continue;
      // Behind the globe's horizon.
      if (x * cx + y * cy + z * cz < 1) continue;
      if (!thin.keep(k, i, flights[i], px * width, py * height, cell)) continue;
      shown[m] = flights[i];
      thin.show(flights[i]);
      fleet.fade(m, opacities[i]);
      const dx = x - cx,
        dy = y - cy,
        dz = z - cz;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      fleet.place(m, x, y, z, headings[i], distance * scale);
      m++;
    }
    // Entries past m are stale; `picked` never returns them.
    this.shownCount = m;
    fleet.mesh.count = m;
    fleet.commit();
    return m;
  }

  /** The aircraft drawn as instance i in the last `place`. */
  picked(i: number): Flight | undefined {
    return i < this.shownCount ? this.shown[i] : undefined;
  }

  /** `rank`: count the kept aircraft into tiles; see `Thinning.rankTiles`. */
  private rankTiles(camera: PerspectiveCamera, height: number, cell: number) {
    const { points, lonLat, count: n } = this;
    const { x: cx, y: cy, z: cz } = camera.position;
    // Pixels per unit length at unit distance.
    const focal = height / (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)));
    for (let i = 0; i < n; i++) {
      const x = points[i * 3],
        y = points[i * 3 + 1],
        z = points[i * 3 + 2];
      // The inverse of earthPoint.
      lonLat[2 * i] = Math.atan2(-z, x) / RAD;
      lonLat[2 * i + 1] = Math.asin(y / Math.hypot(x, y, z)) / RAD;
    }
    const range = Math.hypot(cx, cy, cz);
    this.thin.rankTiles(
      n,
      lonLat,
      (focal / Math.max(range - 1, 1e-6)) * RAD,
      cell,
      (west, south, degrees) => {
        // The tile's area seen from the camera, at its centre.
        const a = (west + degrees / 2) * RAD,
          b = Math.min(south + degrees / 2, 89.9) * RAD;
        const tx = Math.cos(b) * Math.cos(a),
          ty = Math.sin(b),
          tz = -Math.cos(b) * Math.sin(a);
        const dx = cx - tx,
          dy = cy - ty,
          dz = cz - tz;
        const distance = Math.hypot(dx, dy, dz);
        const facing = (tx * dx + ty * dy + tz * dz) / distance;
        const side = degrees * RAD;
        return side * side * Math.cos(b) * (focal / distance) ** 2 * facing;
      },
    );
  }

  private reserve(n: number): void {
    if (this.headings.length >= n) return;
    const size = Math.max(n, this.headings.length * 2);
    this.lonLat = new Float64Array(size * 2);
    this.points = new Float64Array(size * 3);
    this.headings = new Float64Array(size);
    this.opacities = new Float64Array(size);
  }
}
