import test from "node:test";
import assert from "node:assert/strict";
import { PerspectiveCamera, Raycaster, Sphere, Vector2, Vector3 } from "three";
import { OrbitCamera, flightPoint, earthPoint } from "../src/orbit.ts";
import { flights } from "../src/data.ts";

function setup(w = 1440, h = 900) {
  const camera = new PerspectiveCamera(42, w / h, 0.001, 100);
  const orbit = new OrbitCamera();
  orbit.resize(camera, w, h);
  orbit.frame(flights[0], false);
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
test("drag follows the grabbed ground point, cursor zoom holds it, and north stays up", () => {
  for (const tilt of [0, 40]) {
    const { orbit, apply, project, ground } = setup();
    orbit.tilt(tilt);
    apply();
    const point = ground(850, 450);
    orbit.drag(100, 18, 850, 450);
    apply();
    const target = new Vector2(950, 468);
    assert.ok(project(point).distanceTo(target) < 0.01);
    orbit.zoom(1.35, 950, 468);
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
      orbit.frame(f, false);
      apply();
      for (let i = 0; i <= 100; i++) {
        const v = flightPoint(f, i / 100, 60);
        const { x, y } = project(v);
        assert.ok(
          x > (w < 760 ? 16 : w <= 970 ? 290 : 344) &&
            x < w - (w < 760 ? 16 : 94),
          f.id,
        );
        assert.ok(
          y > (w <= 970 ? 164 : 96) && y < h - (w < 760 ? 312 : 164),
          f.id,
        );
        assert.ok(camera.position.dot(v.normalize()) > 1, f.id);
      }
    }
  }
});
test("framing animates along the short longitude arc and yields to manual control", () => {
  const { orbit, apply } = setup();
  orbit.tilt(60);
  orbit.frame(flights[1], true, 0);
  apply(425);
  assert.ok(Math.abs(orbit.pose.tilt - Math.PI / 6) < 0.001);
  orbit.drag(10, 0);
  const interrupted = { ...orbit.pose };
  apply(900);
  assert.deepEqual(orbit.pose, interrupted);
  orbit.frame(flights[1], true, 1000);
  apply(1850);
  assert.equal(orbit.pose.tilt, 0);
  const target = earthPoint(flights[1].path(0.5));
  assert.ok(
    target.distanceTo(
      earthPoint([
        (orbit.pose.lon * 180) / Math.PI,
        (orbit.pose.lat * 180) / Math.PI,
      ]),
    ) < 1e-8,
  );
});

// Camera unit test. A horizontal swipe has the same direction at every latitude.
test("Fusion swipes turn consistently at the rim, center and outside the globe", () => {
  const { orbit } = setup(390, 844);
  const changes = [227, 277, 347, 447, 540].map((y) => {
    orbit.overview(flights[0]);
    const { lon, lat } = orbit.pose;
    orbit.drag(35, 0, 195, y, true);
    assert.equal(orbit.pose.lat, lat);
    return orbit.pose.lon - lon;
  });
  assert.ok(changes.every((d) => d < 0 && d === changes[0]));
  const before = orbit.pose.lon;
  orbit.zoom(2);
  orbit.drag(35, 0, 195, 347, true);
  assert.ok(Math.abs(orbit.pose.lon - before) < Math.abs(changes[0]));
});
