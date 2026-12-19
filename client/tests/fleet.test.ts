import { test } from "vitest";
import assert from "node:assert/strict";
import {
  InstancedBufferAttribute,
  Matrix4,
  PerspectiveCamera,
  Raycaster,
  Texture,
  Vector2,
  Vector3,
} from "three";
import { createFleet, writePose } from "../src/rendering/aircraft/fleet.ts";
import { jetSize } from "../src/rendering/aircraft/local-jets.ts";
import { fleetView, jetGeometry } from "../src/rendering/aircraft/views.ts";

test("the globe defaults to sculpted jets and keeps comparison links working", () => {
  assert.equal(fleetView("/"), "jets");
  assert.equal(fleetView("/fleet/jets"), "jets");
  assert.equal(fleetView("/fleet/classic/"), "classic");
  assert.equal(fleetView("/fleet/lights"), "lights");
  assert.equal(fleetView("/fleet/flow"), "flow");
});

const near = (a: number, b: number, eps = 1e-6) =>
  assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("a pose puts the glyph on the tangent plane, nose toward the next point", () => {
  const out = new Float32Array(32);
  const position = new Vector3(0, 0, 1.1);
  const ahead = new Vector3(0, 0.01, 1.1);
  writePose(out, 1, position, ahead, 0.5);
  assert.deepEqual([...out.slice(0, 16)], new Array(16).fill(0));
  const m = new Matrix4().fromArray(out, 16);
  const origin = new Vector3().applyMatrix4(m);
  near(origin.distanceTo(position), 0);
  // Local +Y is the nose, local +Z is the outward normal.
  const nose = new Vector3(0, 1, 0).transformDirection(m);
  const normal = new Vector3(0, 0, 1).transformDirection(m);
  near(nose.distanceTo(new Vector3(0, 1, 0)), 0);
  near(normal.distanceTo(new Vector3(0, 0, 1)), 0);
  // Uniform scale, right-handed basis.
  near(new Vector3().setFromMatrixColumn(m, 0).length(), 0.5);
  near(new Vector3().setFromMatrixColumn(m, 1).length(), 0.5);
  assert.ok(m.determinant() > 0);
});

test("a pose drops the radial part of the heading", () => {
  const out = new Float32Array(16);
  const position = new Vector3(1, 0, 0);
  // The next point climbs and moves east (-Z at longitude 0).
  writePose(out, 0, position, new Vector3(1.2, 0, -0.01), 1);
  const nose = new Vector3(0, 1, 0).transformDirection(
    new Matrix4().fromArray(out),
  );
  near(nose.dot(position), 0);
  near(nose.z, -1);
});

test("a pose without heading still gives a valid basis", () => {
  const out = new Float32Array(16);
  writePose(out, 0, new Vector3(0, 1, 0), new Vector3(0, 1, 0), 1);
  const m = new Matrix4().fromArray(out);
  assert.ok(out.every(Number.isFinite));
  near(Math.abs(m.determinant()), 1, 1e-5);
});

function overhead() {
  const camera = new PerspectiveCamera(42, 1, 0.001, 100);
  camera.position.set(0, 0, 3);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return camera;
}

test("the fleet picks an instance by ray and ignores hidden ones", () => {
  const fleet = createFleet(3, new Texture());
  const camera = overhead();
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(0, 0), camera);
  const position = new Vector3(0, 0, 1.01);
  fleet.place(0, new Vector3(0.5, 0, 0.9), new Vector3(0.5, 0.1, 0.9), 0.05);
  fleet.place(2, position, new Vector3(0, 0.01, 1.01), 0.05);
  fleet.hide(1);
  fleet.commit();
  assert.equal(fleet.mesh.count, 3);
  assert.equal(ray.intersectObject(fleet.mesh)[0]?.instanceId, 2);
  fleet.hide(2);
  fleet.commit();
  assert.equal(ray.intersectObject(fleet.mesh).length, 0);
  fleet.dispose();
});

test("the fleet keeps a per-instance color buffer", () => {
  const fleet = createFleet(2, new Texture());
  const colors = fleet.mesh.instanceColor!.array;
  assert.deepEqual([...colors], [1, 1, 1, 1, 1, 1]);
  const version = fleet.mesh.instanceColor!.version;
  fleet.tint(1, 0xff0000);
  fleet.commit();
  assert.deepEqual([...colors.slice(3)], [1, 0, 0]);
  assert.ok(fleet.mesh.instanceColor!.version > version);
  fleet.dispose();
});

test("the fleet keeps a per-instance opacity buffer", () => {
  const fleet = createFleet(2, new Texture());
  const alpha = fleet.mesh.geometry.getAttribute(
    "instanceOpacity",
  ) as InstancedBufferAttribute;
  assert.deepEqual([...alpha.array], [1, 1]);
  const version = alpha.version;
  fleet.fade(0, 0.25);
  fleet.commit();
  assert.deepEqual([...alpha.array], [0.25, 1]);
  assert.ok(alpha.version > version);
  fleet.dispose();
});

test("3D jets have depth and preserve the flight index when picked", () => {
  const fleet = createFleet(2, new Texture(), "jets");
  const shape = fleet.mesh.geometry;
  shape.computeBoundingBox();
  assert.ok(shape.boundingBox!.max.z > 0.15);
  assert.ok(shape.boundingBox!.min.z < 0);
  fleet.hide(0);
  fleet.place(1, new Vector3(0, 0, 1), new Vector3(0, 1, 1), 0.1);
  const ray = new Raycaster(new Vector3(0.001, 0, 2), new Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(fleet.mesh)[0]?.instanceId, 1);
  fleet.dispose();
});

test("light markers face the camera even near the horizon", () => {
  const fleet = createFleet(1, new Texture());
  const camera = new PerspectiveCamera();
  camera.position.set(3, 0, 0);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const center = new Vector3(0, 0, 1);
  fleet.billboard(0, center, camera, 0.1);
  const matrix = new Matrix4();
  fleet.mesh.getMatrixAt(0, matrix);
  near(new Vector3(0, 0, 1).transformDirection(matrix).x, 1);
  near(new Vector3().setFromMatrixPosition(matrix).distanceTo(center), 0);
  fleet.dispose();
});

test("local jets gain detail and grow to a bounded airport size", () => {
  assert.ok(jetSize(4) < jetSize(10));
  assert.ok(jetSize(10) < jetSize(15));
  assert.equal(jetSize(15), jetSize(22));
  const globe = jetGeometry(),
    local = jetGeometry(true);
  assert.ok(local.attributes.position.count > globe.attributes.position.count);
  assert.equal(local.attributes.color.count, local.attributes.position.count);
  globe.dispose();
  local.dispose();
});
