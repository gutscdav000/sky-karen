import { test } from "vitest";
import assert from "node:assert/strict";
import {
  InstancedBufferAttribute,
  Matrix4,
  PerspectiveCamera,
  Raycaster,
  Vector2,
  Vector3,
} from "three";
import { createFleet, writePose } from "../src/rendering/aircraft/fleet.ts";
import { jetSize } from "../src/rendering/aircraft/local-jets.ts";
import { jetGeometry } from "../src/rendering/aircraft/jet.ts";

const near = (a: number, b: number, eps = 1e-6) =>
  assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("a pose puts the glyph on the tangent plane, nose along the heading", () => {
  const out = new Float32Array(32);
  // Over the north pole's axis (+y up): at (0, 0, 1.1) north is +y.
  writePose(out, 1, 0, 0, 1.1, 0, 0.5);
  assert.deepEqual([...out.slice(0, 16)], new Array(16).fill(0));
  const m = new Matrix4().fromArray(out, 16);
  const origin = new Vector3().applyMatrix4(m);
  near(origin.distanceTo(new Vector3(0, 0, 1.1)), 0);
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

test("a heading of 90 degrees points east, which is -z at longitude 0", () => {
  const out = new Float32Array(16);
  writePose(out, 0, 1.2, 0, 0, Math.PI / 2, 1);
  const nose = new Vector3(0, 1, 0).transformDirection(
    new Matrix4().fromArray(out),
  );
  near(nose.x, 0);
  near(nose.z, -1);
});

test("a pose at a pole or without a heading still gives a valid basis", () => {
  for (const heading of [NaN, 0.7]) {
    const out = new Float32Array(16);
    writePose(out, 0, 0, 1, 0, heading, 1);
    const m = new Matrix4().fromArray(out);
    assert.ok(out.every(Number.isFinite));
    near(m.determinant(), 1, 1e-5);
    const nose = new Vector3(0, 1, 0).transformDirection(m);
    near(nose.y, 0);
  }
});

function overhead() {
  const camera = new PerspectiveCamera(42, 1, 0.001, 100);
  camera.position.set(0, 0, 3);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return camera;
}

test("the fleet picks an instance by ray, only below its count", () => {
  const fleet = createFleet(3);
  const camera = overhead();
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(0, 0), camera);
  fleet.place(0, 0.5, 0, 0.9, 0, 0.05);
  fleet.place(1, 0, 0, 1.01, 0, 0.05);
  fleet.mesh.count = 2;
  fleet.commit();
  assert.equal(ray.intersectObject(fleet.mesh)[0]?.instanceId, 1);
  fleet.mesh.count = 1;
  fleet.commit();
  assert.equal(ray.intersectObject(fleet.mesh).length, 0);
  fleet.dispose();
});

test("commit uploads only the instances in use", () => {
  const fleet = createFleet(8);
  const alpha = fleet.mesh.geometry.getAttribute(
    "instanceOpacity",
  ) as InstancedBufferAttribute;
  fleet.mesh.count = 3;
  fleet.fade(2, 0.5);
  fleet.commit();
  assert.deepEqual(fleet.mesh.instanceMatrix.updateRanges, [
    { start: 0, count: 48 },
  ]);
  assert.deepEqual(alpha.updateRanges, [{ start: 0, count: 3 }]);
  // Nothing drawn: nothing to upload.
  const version = fleet.mesh.instanceMatrix.version;
  fleet.mesh.count = 0;
  fleet.commit();
  assert.equal(fleet.mesh.instanceMatrix.version, version);
  fleet.dispose();
});

test("the fleet keeps a per-instance opacity buffer", () => {
  const fleet = createFleet(2);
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
  const fleet = createFleet(2);
  const shape = fleet.mesh.geometry;
  shape.computeBoundingBox();
  assert.ok(shape.boundingBox!.max.z > 0.15);
  assert.ok(shape.boundingBox!.min.z < 0);
  fleet.place(1, 0, 0, 1, 0, 0.1);
  const ray = new Raycaster(new Vector3(0.001, 0, 2), new Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(fleet.mesh)[0]?.instanceId, 1);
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
