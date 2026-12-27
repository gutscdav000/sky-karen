import * as T from "three";

import { EMERGENCY_COLOR } from "../../domain/emergency.ts";
import { jetGeometry } from "./jet.ts";

/** The emergency colour as GLSL numbers. */
const ALERT_RGB = new T.Color(EMERGENCY_COLOR)
  .toArray()
  .map((c) => c.toFixed(4))
  .join(",");

/**
 * Write a column-major matrix that lays a unit quad on the tangent plane at
 * the globe point (x, y, z): local +Y points along `heading` (radians
 * clockwise from north), local +Z points away from the globe. East is
 * up × the polar axis (world +y), so no latitude or longitude is needed; at a
 * pole it falls back to -z, the east of longitude 0. A heading that is not
 * finite points north.
 */
export function writePose(
  out: Float32Array,
  index: number,
  x: number,
  y: number,
  z: number,
  heading: number,
  scale: number,
) {
  const r = Math.sqrt(x * x + y * y + z * z);
  const ux = x / r,
    uy = y / r,
    uz = z / r;
  let ex = z,
    ez = -x;
  const e = Math.sqrt(ex * ex + ez * ez);
  if (e === 0) {
    ex = 0;
    ez = -1;
  } else {
    ex /= e;
    ez /= e;
  }
  // north = up × east; east has no y.
  const nx = uy * ez,
    ny = uz * ex - ux * ez,
    nz = -uy * ex;
  const finite = Number.isFinite(heading);
  const c = finite ? Math.cos(heading) : 1,
    s = finite ? Math.sin(heading) : 0;
  // The nose: north and east are orthonormal, so it is a unit vector.
  const fx = nx * c + ex * s,
    fy = ny * c,
    fz = nz * c + ez * s;
  // right = nose × up.
  const rx = fy * uz - fz * uy,
    ry = fz * ux - fx * uz,
    rz = fx * uy - fy * ux;
  const o = index * 16;
  out[o] = rx * scale;
  out[o + 1] = ry * scale;
  out[o + 2] = rz * scale;
  out[o + 3] = 0;
  out[o + 4] = fx * scale;
  out[o + 5] = fy * scale;
  out[o + 6] = fz * scale;
  out[o + 7] = 0;
  out[o + 8] = ux * scale;
  out[o + 9] = uy * scale;
  out[o + 10] = uz * scale;
  out[o + 11] = 0;
  out[o + 12] = x;
  out[o + 13] = y;
  out[o + 14] = z;
  out[o + 15] = 1;
}

/**
 * All aircraft markers in one draw call. Instance `i` belongs to flight `i`
 * of the caller's list; picking returns that index as `instanceId`.
 */
export function createFleet(capacity: number, detailed = false) {
  const geometry = jetGeometry(detailed);
  const material = new T.MeshPhongMaterial({
    vertexColors: true,
    side: T.DoubleSide,
    transparent: true,
    shininess: 24,
  });
  const mesh = new T.InstancedMesh(geometry, material, capacity);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  // Instances move every frame, so skip culling and give raycasts a fixed bound
  // that holds every altitude the globe can show.
  mesh.frustumCulled = false;
  mesh.boundingSphere = new T.Sphere(new T.Vector3(), 2);
  const matrices = mesh.instanceMatrix.array as Float32Array;
  // Per-instance opacity, so live aircraft can fade in and out.
  const alphas = new Float32Array(capacity).fill(1);
  const alpha = new T.InstancedBufferAttribute(alphas, 1);
  mesh.geometry.setAttribute("instanceOpacity", alpha);
  // 1 for an aircraft with an emergency code, else 0.
  const alerts = new Float32Array(capacity);
  const alert = new T.InstancedBufferAttribute(alerts, 1);
  mesh.geometry.setAttribute("instanceAlert", alert);
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float instanceOpacity;\nvarying float vInstanceOpacity;\nattribute float instanceAlert;\nvarying float vInstanceAlert;",
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvInstanceOpacity = instanceOpacity;\nvInstanceAlert = instanceAlert;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying float vInstanceOpacity;\nvarying float vInstanceAlert;",
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>\ndiffuseColor.a *= vInstanceOpacity;\ndiffuseColor.rgb = mix(diffuseColor.rgb, vec3(${ALERT_RGB}), vInstanceAlert * 0.8);`,
      );
  };
  let faded = false,
    alerted = false;
  return {
    capacity,
    mesh,
    material,
    /** Pose instance i at a globe point; see `writePose`. */
    place(
      i: number,
      x: number,
      y: number,
      z: number,
      heading: number,
      scale: number,
    ) {
      writePose(matrices, i, x, y, z, heading, scale);
    },
    fade(i: number, opacity: number) {
      if (alphas[i] === opacity) return;
      alphas[i] = opacity;
      faded = true;
    },
    /** Paint instance i in the emergency colour, or its own. */
    alert(i: number, on: boolean) {
      const value = on ? 1 : 0;
      if (alerts[i] === value) return;
      alerts[i] = value;
      alerted = true;
    },
    /** Upload the first `mesh.count` instances: only those are drawn. */
    commit() {
      const n = mesh.count;
      // A zero-length range would upload the whole buffer; nothing is drawn.
      if (n === 0) return;
      upload(mesh.instanceMatrix, n * 16);
      if (faded) upload(alpha, n);
      if (alerted) upload(alert, n);
      faded = alerted = false;
    },
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
      mesh.dispose();
    },
  };
}
export type Fleet = ReturnType<typeof createFleet>;

/** Mark the first `count` values of an attribute for upload, and only those. */
function upload(attribute: T.BufferAttribute, count: number) {
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count);
  attribute.needsUpdate = true;
}

// The globe and map share jet buffer management. Each camera supplies
// its own pose because the globe uses world units and the map uses CSS pixels.
export function sceneFleet(scene: T.Scene, detailed = false) {
  let fleet = createFleet(64, detailed);
  scene.add(fleet.mesh);
  return {
    reserve(count: number) {
      if (count > fleet.capacity) {
        scene.remove(fleet.mesh);
        fleet.dispose();
        fleet = createFleet(Math.max(count, fleet.capacity * 2), detailed);
        scene.add(fleet.mesh);
      }
      return fleet;
    },
    dispose() {
      scene.remove(fleet.mesh);
      fleet.dispose();
    },
  };
}
