import { test } from "vitest";
import assert from "node:assert/strict";
import { PerspectiveCamera, Raycaster, Sphere, Vector2, Vector3 } from "three";
import {
  OrbitCamera,
  airPoint,
  earthPoint,
  globePoint,
  positionPoint,
} from "../src/rendering/camera/orbit.ts";
import { fromLatLon, toLatLon } from "../src/motion/geo.ts";
import { SimSource, flightTrack, start, type Flight } from "../src/data.ts";

const flights = new SimSource().flights();
const track = (f: Flight) => flightTrack(f, start);

function setup(w = 1440, h = 900) {
  const camera = new PerspectiveCamera(42, w / h, 0.001, 100);
  const orbit = new OrbitCamera();
  orbit.resize(camera, w, h);
  orbit.frame(track(flights[0]), false);
  function apply(now = 0) {
    orbit.apply(camera, now);
    camera.updateMatrixWorld();
  }
  function project(point: Vector3) {
    const v = point.clone().project(camera);
    return new Vector2(((1 + v.x) * w) / 2, ((1 - v.y) * h) / 2);
  }
  function ground(x: number, y: number) {
    const ray = new Raycaster();
    ray.setFromCamera(new Vector2((x * 2) / w - 1, 1 - (y * 2) / h), camera);
    return ray.ray.intersectSphere(
      new Sphere(new Vector3(), 1),
      new Vector3(),
    )!;
  }
  apply();
  return { camera, orbit, apply, project, ground };
}
test("cursor zoom holds a ground point and keeps north up", () => {
  for (const tilt of [0, 40]) {
    const { orbit, apply, project, ground } = setup();
    orbit.tilt(tilt);
    apply();
    const point = ground(850, 450);
    const target = new Vector2(850, 450);
    orbit.zoom(1.35, 850, 450);
    apply();
    assert.ok(project(point).distanceTo(target) < 0.01);
    const { lon, lat } = orbit.pose;
    const center = project(
      earthPoint([(lon * 180) / Math.PI, (lat * 180) / Math.PI]),
    );
    const north = project(
      earthPoint([(lon * 180) / Math.PI, (lat * 180) / Math.PI + 0.1]),
    );
    assert.ok(north.y < center.y && Math.abs(north.x - center.x) < 0.001);
  }
});
test("every route fits with both airports visible above the horizon", () => {
  for (const [w, h] of [
    [1440, 900],
    [390, 844],
    [820, 768],
  ]) {
    const { camera, orbit, apply, project } = setup(w, h);
    for (const f of flights) {
      orbit.frame(track(f), false);
      apply();
      for (let i = 0; i <= 100; i++) {
        const v = airPoint(f.plan!.at(i / 100), 60);
        const { x, y } = project(v);
        assert.ok(
          x > (w < 760 ? 16 : w <= 970 ? 290 : 344) &&
            x < w - (w < 760 ? 16 : 94),
          f.callsign,
        );
        assert.ok(
          y > (w <= 970 ? 164 : 96) && y < h - (w < 760 ? 312 : 164),
          f.callsign,
        );
        assert.ok(camera.position.dot(v.normalize()) > 1, f.callsign);
      }
    }
  }
});
test("framing animates along the short longitude arc and yields to manual control", () => {
  const { orbit, apply } = setup();
  orbit.tilt(60);
  orbit.frame(track(flights[1]), true, 0);
  apply(425);
  assert.ok(Math.abs(orbit.pose.tilt - Math.PI / 6) < 0.001);
  orbit.drag(10, 0);
  const interrupted = { ...orbit.pose };
  apply(900);
  assert.deepEqual(orbit.pose, interrupted);
  orbit.frame(track(flights[1]), true, 1000);
  apply(1850);
  assert.equal(orbit.pose.tilt, 0);
  const middle = flights[1].plan!.at(0.5);
  const target = earthPoint([middle.lon, middle.lat]);
  assert.ok(
    target.distanceTo(
      earthPoint([
        (orbit.pose.lon * 180) / Math.PI,
        (orbit.pose.lat * 180) / Math.PI,
      ]),
    ) < 1e-8,
  );
});

test("Fusion swipes rotate independently and slow down at higher zoom", () => {
  const { orbit } = setup(390, 844);
  orbit.overview(track(flights[0]));
  const { lon, lat } = orbit.pose;
  orbit.drag(35, 0);
  assert.equal(orbit.pose.lat, lat);
  const delta = orbit.pose.lon - lon;
  assert.ok(delta < 0);
  orbit.drag(0, 20);
  assert.equal(orbit.pose.lon, lon + delta);
  assert.ok(orbit.pose.lat > lat);
  orbit.zoom(2);
  const before = orbit.pose.lon;
  orbit.drag(35, 0);
  assert.ok(Math.abs(orbit.pose.lon - before) < Math.abs(delta));
});

test("airport zoom keeps the TPA center and returns to the globe on framing", () => {
  const { orbit } = setup(390, 844);
  orbit.focus([-82.5332475, 27.9754694]);
  const initial = orbit.localView(390, 844);
  assert.ok(initial.zoom > 11 && initial.zoom < 14);
  assert.ok(Math.abs(initial.center[0] + 82.5332475) < 1e-8);
  orbit.zoom(2);
  assert.ok(Math.abs(orbit.localView(390, 844).zoom - initial.zoom - 1) < 1e-8);
  orbit.drag(25, 10);
  assert.ok(orbit.localView(390, 844).center[0] < initial.center[0]);
  orbit.frame(track(flights[0]), false);
  assert.equal(orbit.local, false);
});

test("zoom prepares tiles before the globe texture loses regional detail", () => {
  for (const [width, height] of [
    [390, 844],
    [1440, 900],
    [844, 390],
  ]) {
    const { orbit } = setup(width, height);
    const flight = flights.find((f) => f.callsign === "DL420")!;
    orbit.overview(track(flight));
    assert.equal(orbit.local, false);
    assert.equal(orbit.prepareMap, false);
    orbit.frame(track(flight), false);
    assert.equal(orbit.local, false);
    assert.equal(orbit.prepareMap, true);
    orbit.zoom(1.25);
    assert.equal(orbit.local, true);
    orbit.zoom(0.8);
    assert.equal(orbit.local, false);
    orbit.pose.range = 0.4;
    assert.equal(orbit.local, true);
  }
});

test("JFK regional view reaches vector detail before tile handoff, even while loading", () => {
  for (const [w, h] of [
    [1334, 1286],
    [390, 844],
    [1440, 900],
  ]) {
    const { orbit, camera } = setup(w, h);
    orbit.overview(track(flights[0]));
    assert.equal(orbit.regionBlend, 0);
    orbit.region([-73.78, 40.64]);
    assert.equal(orbit.regionBlend, 1);
    assert.equal(orbit.local, false);
    assert.ok(Math.abs(orbit.localView(w, h).center[0] + 73.78) < 1e-8);
    orbit.zoom(1.15);
    assert.equal(orbit.local, true);
    orbit.apply(camera, 0, true);
    const hold = camera.position.length();
    orbit.zoom(4);
    orbit.apply(camera, 0, true);
    assert.ok(Math.abs(camera.position.length() - hold) < 1e-7);
  }
});

test("the axis swap places a motion vector where the lat/lon path did", () => {
  let seed = 1;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 1000; i++) {
    const lat = Math.asin(2 * random() - 1) / (Math.PI / 180);
    const lon = 360 * random() - 180;
    const altitude = 45000 * random();
    const unit = fromLatLon(lat, lon);
    // The old path: motion vector -> lat/lon -> globe point.
    const [la, lo] = toLatLon(unit);
    const old = airPoint({ lon: lo, lat: la, altitude }, 60);
    const swapped = positionPoint({ lon, lat, altitude, heading: 0, unit }, 60);
    assert.ok(old.distanceTo(swapped) < 1e-9, `${lat}, ${lon}`);
    assert.ok(globePoint(unit).distanceTo(earthPoint([lon, lat])) < 1e-9);
  }
});

test("a position without a unit vector falls back to its lat/lon", () => {
  const p = { lon: 8.57, lat: 50.03, altitude: 35000, heading: 0 };
  assert.ok(positionPoint(p, 60).distanceTo(airPoint(p, 60)) === 0);
});

test("keepView: a new layout no longer refits the framed track, but a running move ends", () => {
  const compact = (bottom: number) =>
    ({ left: 12, right: 308, top: 100, bottom }) as const;
  const wide = [
    { lon: 0, lat: 30, altitude: 0 },
    { lon: 40, lat: 60, altitude: 0 },
  ];
  const { camera, orbit } = setup(320, 568);
  orbit.resize(camera, 320, 568, compact(250));
  orbit.frame(wide, false);
  const fitted = orbit.view;
  orbit.resize(camera, 320, 568, compact(420));
  assert.notDeepEqual(orbit.view, fitted); // the usual refit
  orbit.resize(camera, 320, 568, compact(250));
  assert.deepEqual(orbit.view, fitted);
  orbit.keepView();
  orbit.resize(camera, 320, 568, compact(420));
  assert.deepEqual(orbit.view, fitted);

  orbit.setView({ lon: 0, lat: 0, range: 3, tilt: 0 });
  orbit.resize(camera, 320, 568, compact(250));
  orbit.frame(wide, true, 1000);
  orbit.apply(camera, 1200);
  orbit.keepView();
  orbit.resize(camera, 320, 568, compact(420));
  orbit.apply(camera, 3000);
  assert.deepEqual(orbit.pose, {
    lon: (fitted.lon * Math.PI) / 180,
    lat: orbit.pose.lat,
    range: fitted.range,
    tilt: 0,
  });
});
