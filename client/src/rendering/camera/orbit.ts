import { globeHeight } from "../height.ts";
import { MathUtils, PerspectiveCamera, Ray, Sphere, Vector3 } from "three";
import type { AirPoint, Point, Position } from "../../domain/flight.ts";
import {
  EARTH_RADIUS_FT,
  EARTH_RADIUS_KM,
  MAX_MAP_LAT,
} from "../../domain/earth.ts";
import { drawnAltitude } from "../../domain/ground.ts";
import type { Vec3 } from "../../motion/geo.ts";

const rad = Math.PI / 180;
/** Kilometres that `focus` (an airport) fits across the shorter usable axis. */
const AIRPORT_KM = 6;
/** The same for `regional`: about 150 miles. */
const REGION_KM = 240;
const globe = new Sphere(new Vector3(), 1);
/**
 * The closest range, in globe radii, where the globe stands in for the map:
 * about 130 km. The globe has no more detail, and a tilted camera stays above
 * the aircraft.
 */
const MIN_GLOBE_RANGE = 0.02;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
export function earthPoint([a, b]: Point, out = new Vector3()) {
  const x = a * rad,
    y = b * rad;
  return out.set(
    Math.cos(y) * Math.cos(x),
    Math.sin(y),
    -Math.cos(y) * Math.sin(x),
  );
}
/**
 * The globe point of a motion-space vector p (z through the north pole, x
 * through 0° N 0° E; see motion/geo.ts): a fixed axis swap, no trigonometry.
 * Equal to earthPoint of p's latitude and longitude.
 */
export function globePoint(p: Vec3, out = new Vector3()) {
  return out.set(p[0], p[2], -p[1]);
}
/** The horizontal unit vector of a heading in degrees clockwise from north. */
export function headingVector(lon: number, heading: number, up: Vector3) {
  const east = new Vector3(-Math.sin(lon * rad), 0, -Math.cos(lon * rad));
  const north = up.clone().cross(east);
  return north
    .multiplyScalar(Math.cos(heading * rad))
    .addScaledVector(east, Math.sin(heading * rad))
    .normalize();
}
/** The globe radius of an altitude in feet, scaled by heightScale. */
export const altitudeLift = (altitude: number, heightScale: number) =>
  1 + (altitude * heightScale) / EARTH_RADIUS_FT;
/** A point in the air, with its altitude in feet scaled by heightScale. */
export function airPoint(
  { lon, lat, altitude }: AirPoint,
  heightScale: number,
  out?: Vector3,
) {
  return earthPoint([lon, lat], out).multiplyScalar(
    altitudeLift(altitude, heightScale),
  );
}
/**
 * airPoint of an aircraft position, at its `drawnAltitude`: on the surface
 * when it is on the ground, and never below it. A live position carries its motion-space
 * unit vector: the axis swap places it with no trigonometry.
 */
export function positionPoint(
  position: Position,
  heightScale: number,
  out?: Vector3,
) {
  const altitude = drawnAltitude(position);
  return position.unit
    ? globePoint(position.unit, out).multiplyScalar(
        altitudeLift(altitude, heightScale),
      )
    : airPoint(
        { lon: position.lon, lat: position.lat, altitude },
        heightScale,
        out,
      );
}
/** The camera in a shareable link: degrees, globe radii above the surface, degrees of tilt. */
export interface CameraView {
  lon: number;
  lat: number;
  range: number;
  tilt: number;
}
type Pose = { lon: number; lat: number; range: number; tilt: number };
function basis({ lon, lat }: Pose) {
  const up = earthPoint([lon / rad, lat / rad]);
  const east = new Vector3(-Math.sin(lon), 0, -Math.cos(lon));
  return { up, east, north: up.clone().cross(east) };
}
export class OrbitCamera {
  pose: Pose = { lon: 0, lat: 0, range: 2, tilt: 0 };
  /**
   * Counts the camera moves that were asked for. A new layout, which fits the
   * same view into the space left, is not one.
   */
  moves = 0;
  private transition?: { from: Pose; to: Pose; start: number };
  private x = 0;
  private y = 0;
  private focal = 0;
  private halfWidth = 0;
  private halfHeight = 0;
  /** CSS pixels from the target to the farther of the top and bottom edges. */
  private reach = 0;
  /** The latitude (radians) up to which the camera can go below MIN_GLOBE_RANGE. */
  private streetLat = 0;
  private framed?: readonly AirPoint[];
  private framedCenter?: AirPoint;
  private wholeGlobe = false;
  /** The view is `regional`: a new layout keeps its scale. */
  private atRegion = false;
  resize(
    camera: PerspectiveCamera,
    w: number,
    h: number,
    bounds?: { left: number; right: number; top: number; bottom: number },
  ) {
    // Keep the route between the flight panel, zoom buttons and playback controls.
    const mobile = w < 760;
    const left = bounds?.left ?? (mobile ? 16 : w <= 970 ? 290 : 344);
    const right = bounds?.right ?? w - (mobile ? 16 : 94);
    const top = bounds?.top ?? (w <= 970 ? 164 : 96);
    const bottom =
      bounds?.bottom ?? h - (mobile ? (h <= 550 ? 150 : 312) : 164);
    this.x = (left + right) / 2;
    this.y = (top + bottom) / 2;
    this.reach = Math.max(this.y, h - this.y);
    this.halfWidth = (right - left) * 0.43;
    this.halfHeight = Math.max(55, (bottom - top) * 0.42);
    this.focal = h / (2 * Math.tan((camera.fov * rad) / 2));
    // Allow for a target at the very edge of the screen: then no panel that opens
    // later can push a street-level view past the map.
    this.streetLat = MAX_MAP_LAT * rad - (MIN_GLOBE_RANGE * h) / this.focal;
    camera.setViewOffset(w, h, w / 2 - this.x, h / 2 - this.y, w, h);
    if (this.framed) {
      const { moves } = this;
      const tilt = this.pose.tilt;
      if (this.wholeGlobe) this.overview(this.framed);
      else this.frame(this.framed, false, undefined, this.framedCenter);
      this.pose.tilt = tilt;
      this.moves = moves;
    } else if (this.atRegion)
      (this.transition?.to ?? this.pose).range = this.rangeAcross(REGION_KM);
  }
  /** Show the whole globe, centered on a track. */
  overview(track: readonly AirPoint[]) {
    this.frame(track, false);
    this.wholeGlobe = true;
    // Fit the globe's visible disc, leaving room for the atmosphere.
    const radius = Math.min(this.halfWidth, this.halfHeight) * 1.06;
    this.pose.range = Math.max(
      this.pose.range,
      Math.hypot(1, this.focal / radius) - 1,
    );
  }
  /**
   * Fit a track (see flightTrack) on screen, centered on `center`: by default
   * its middle point.
   */
  frame(
    track: readonly AirPoint[],
    animate: boolean,
    now = performance.now(),
    center?: AirPoint,
  ) {
    this.moves++;
    const { lon, lat } = center ?? track[(track.length - 1) >> 1];
    const to = {
      lon: lon * rad,
      lat: lat * rad,
      // Leave a framed 3D route one zoom step outside the map.
      range: Math.max(0.48, this.detailRange * 1.08),
      tilt: 0,
    };
    const { up, east, north } = basis(to);
    // Bound the elevated path and its ground track in the perspective frustum.
    for (const point of track) {
      const v = airPoint(point, globeHeight);
      const depth = v.dot(up);
      to.range = Math.max(
        to.range,
        depth -
          1 +
          this.focal *
            Math.max(
              Math.abs(v.dot(east)) / this.halfWidth,
              Math.abs(v.dot(north)) / this.halfHeight,
            ),
        v.length() / Math.max(0.001, depth) - 0.96,
      );
    }
    this.framed = track;
    this.framedCenter = center;
    this.wholeGlobe = false;
    this.atRegion = false;
    this.go(to, animate, now);
  }
  private go(to: Pose, animate: boolean, now: number) {
    this.transition = animate
      ? { from: { ...this.pose }, to, start: now }
      : undefined;
    if (!animate) this.pose = to;
  }
  apply(
    camera: PerspectiveCamera,
    now = performance.now(),
    waitingForMap = false,
  ) {
    if (this.transition) {
      const { from, to, start } = this.transition;
      const t = MathUtils.smoothstep(now - start, 0, 850);
      this.pose = {
        lon: from.lon + wrap(to.lon - from.lon) * t,
        lat: MathUtils.lerp(from.lat, to.lat, t),
        range: MathUtils.lerp(from.range, to.range, t),
        tilt: from.tilt * (1 - t),
      };
      if (t === 1) this.transition = undefined;
    }
    const { up, north } = basis(this.pose);
    const { tilt } = this.pose;
    // Keep the requested zoom in pose while the first map tiles load.
    const range =
      waitingForMap && !this.pastMap
        ? Math.max(this.detailRange, this.pose.range)
        : this.pose.range;
    camera.position
      .copy(up)
      .multiplyScalar(1 + range * Math.cos(tilt))
      .addScaledVector(north, -range * Math.sin(tilt));
    camera.up
      .copy(north)
      .multiplyScalar(Math.cos(tilt))
      .addScaledVector(up, Math.sin(tilt));
    camera.lookAt(up);
    return this.pose.tilt / rad;
  }
  private get detailRange() {
    // At the center, a texel spans 2π * focal / (width * range) CSS pixels.
    // Use the coarsest theme for a stable transition when changing styles.
    // Bound the range so a very tall viewport still gets a globe overview.
    const terrainWidth = 2048;
    return MathUtils.clamp(
      (2 * Math.PI * this.focal) / (terrainWidth * 4),
      0.42,
      0.95,
    );
  }
  get regionBlend() {
    return (
      1 - MathUtils.smoothstep(this.pose.range / this.detailRange, 1.1, 1.85)
    );
  }
  region([lon, lat]: Point) {
    this.manual();
    this.pose = {
      lon: lon * rad,
      lat: lat * rad,
      range: this.detailRange * 1.08,
      tilt: 0,
    };
  }
  /** The camera for a shareable link, in degrees (see features/share). */
  get view(): CameraView {
    const pose = this.transition?.to ?? this.pose;
    return {
      lon: wrap(pose.lon) / rad,
      lat: pose.lat / rad,
      range: pose.range,
      tilt: pose.tilt / rad,
    };
  }
  /** Move the camera at once to a view from a link. */
  setView({ lon, lat, range, tilt }: CameraView) {
    this.manual();
    const y = lat * rad;
    this.pose = {
      lon: lon * rad,
      lat: y,
      range: MathUtils.clamp(range, this.offMap(y) ? MIN_GLOBE_RANGE : 1e-7, 6),
      tilt: MathUtils.clamp(tilt, 0, 70) * rad,
    };
  }
  /** The vector map shows this view, or can after a zoom in. */
  get prepareMap() {
    return (
      this.local ||
      (this.pose.range <= this.detailRange * 1.6 && !this.offMap(this.pose.lat))
    );
  }
  /** This view reaches past the edge of the map, which cannot center it. */
  private get pastMap() {
    const { lat, range } = this.pose;
    return (
      Math.abs(lat) > MAX_MAP_LAT * rad - (range * this.reach) / this.focal
    );
  }
  /** Too close to the edge of the map for a street-level view. */
  private offMap(lat: number) {
    return Math.abs(lat) > this.streetLat;
  }
  /** Keep a view too close for the globe on the map. */
  private clampLat(lat: number) {
    const max =
      this.pose.range < MIN_GLOBE_RANGE ? this.streetLat : Math.PI / 2;
    return MathUtils.clamp(lat, -max, max);
  }
  /** Close enough for the vector map, also where that has no coverage. */
  private get close() {
    return this.pose.range <= this.detailRange;
  }
  /** The vector map shows this view. */
  get local() {
    return this.close && !this.pastMap;
  }
  /**
   * How much the globe exaggerates aircraft height. Where it stands in for the
   * map, the camera can be below an exaggerated aircraft: true scale there.
   */
  get heightScale() {
    return this.close && this.pastMap ? 1 : globeHeight;
  }
  focus([lon, lat]: Point) {
    this.manual();
    this.pose = {
      lon: lon * rad,
      lat: lat * rad,
      range: this.rangeAcross(AIRPORT_KM),
      tilt: 0,
    };
  }
  /** Center a point, with the region around it (`REGION_KM`) on screen. */
  regional([lon, lat]: Point, animate: boolean, now = performance.now()) {
    this.manual();
    this.atRegion = true;
    const to = {
      lon: lon * rad,
      lat: lat * rad,
      range: this.rangeAcross(REGION_KM),
      tilt: 0,
    };
    this.go(to, animate, now);
  }
  /** The range that fits `km` of ground across the shorter usable screen axis. */
  private rangeAcross(km: number) {
    const pixels = Math.max(110, 2 * Math.min(this.halfWidth, this.halfHeight));
    return (km * this.focal) / (EARTH_RADIUS_KM * pixels);
  }
  localView(width: number, height: number) {
    const { lon, lat, range, tilt } = this.pose;
    // Match pixels per radian at the globe target to Mercator's 512px world.
    const zoom = Math.log2(
      (2 * Math.PI * Math.cos(lat) * this.focal) / (512 * range),
    );
    const dx = 2 * this.x - width,
      dy = 2 * this.y - height;
    return {
      center: [wrap(lon) / rad, lat / rad] as Point,
      zoom,
      pitch: tilt / rad,
      padding: {
        left: Math.max(0, dx),
        right: Math.max(0, -dx),
        top: Math.max(0, dy),
        bottom: Math.max(0, -dy),
      },
    };
  }
  private manual() {
    this.moves++;
    this.transition = undefined;
    this.framed = undefined;
    this.framedCenter = undefined;
    this.atRegion = false;
  }
  tilt(degrees: number) {
    if (this.transition) this.manual();
    else this.moves++;
    this.pose.tilt = MathUtils.clamp(degrees, 0, 70) * rad;
  }
  // Ray in the target's local east, north, up coordinates.
  private surface(x: number, y: number) {
    const { tilt, range } = this.pose;
    const c = Math.cos(tilt),
      s = Math.sin(tilt);
    const v = (this.y - y) / this.focal;
    return new Ray(
      new Vector3(0, -range * s, 1 + range * c),
      new Vector3((x - this.x) / this.focal, v * c + s, v * s - c).normalize(),
    ).intersectSphere(globe, new Vector3());
  }
  private anchor(before: Vector3, after: Vector3) {
    const { up, north, east } = basis(this.pose);
    const point = up
      .multiplyScalar(before.z)
      .addScaledVector(north, before.y)
      .addScaledVector(east, before.x);
    // Solve for latitude first so the globe never rolls around the viewing axis.
    const angle = Math.asin(
      MathUtils.clamp(point.y / Math.hypot(after.y, after.z), -1, 1),
    );
    const offset = Math.atan2(after.y, after.z);
    const a = wrap(angle - offset),
      b = wrap(Math.PI - angle - offset);
    const lat = this.clampLat(
      Math.abs(a - this.pose.lat) < Math.abs(b - this.pose.lat) ? a : b,
    );
    const lon =
      Math.atan2(-point.z, point.x) -
      Math.atan2(after.x, after.z * Math.cos(lat) - after.y * Math.sin(lat));
    this.pose.lon += wrap(lon - this.pose.lon);
    this.pose.lat = lat;
  }
  drag(dx: number, dy: number) {
    this.manual();
    // Rotate each axis independently, including swipes outside the globe.
    const step = Math.min(this.pose.range / this.focal, 0.007);
    // Close up, the ground follows the pointer; at a pole it turns, not spins.
    this.pose.lon -=
      (dx * step) / (this.close ? Math.max(0.02, Math.cos(this.pose.lat)) : 1);
    this.pose.lat = this.clampLat(
      this.pose.lat + (dy * step) / (this.close ? Math.cos(this.pose.tilt) : 1),
    );
  }
  zoom(factor: number, x = this.x, y = this.y) {
    this.manual();
    const before = this.surface(x, y);
    this.pose.range = MathUtils.clamp(
      this.pose.range / factor,
      this.offMap(this.pose.lat)
        ? MIN_GLOBE_RANGE
        : (2 * Math.PI * Math.cos(this.pose.lat) * this.focal) /
            (512 * 2 ** 19),
      Math.max(6, this.pose.range),
    );
    const after = this.surface(x, y);
    if (before && after) this.anchor(before, after);
  }
}
