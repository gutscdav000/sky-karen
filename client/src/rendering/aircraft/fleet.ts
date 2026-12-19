import * as T from "three";

import { jetGeometry } from "./jet.ts";

const up = new T.Vector3(),
  nose = new T.Vector3(),
  right = new T.Vector3();

/**
 * Write a column-major matrix that lays a unit quad on the tangent plane at
 * `position`: local +Y points toward `ahead`, local +Z points away from the globe.
 */
export function writePose(
  out: Float32Array,
  index: number,
  position: T.Vector3,
  ahead: T.Vector3,
  scale: number,
) {
  up.copy(position).normalize();
  nose.subVectors(ahead, position);
  nose.addScaledVector(up, -nose.dot(up));
  // A missing heading falls back to any tangent direction.
  if (nose.lengthSq() < 1e-24) {
    nose.set(0, 1, 0).addScaledVector(up, -up.y);
    if (nose.lengthSq() < 1e-12) nose.set(1, 0, 0).addScaledVector(up, -up.x);
  }
  nose.normalize();
  right.crossVectors(nose, up);
  const o = index * 16;
  out[o] = right.x * scale;
  out[o + 1] = right.y * scale;
  out[o + 2] = right.z * scale;
  out[o + 3] = 0;
  out[o + 4] = nose.x * scale;
  out[o + 5] = nose.y * scale;
  out[o + 6] = nose.z * scale;
  out[o + 7] = 0;
  out[o + 8] = up.x * scale;
  out[o + 9] = up.y * scale;
  out[o + 10] = up.z * scale;
  out[o + 11] = 0;
  out[o + 12] = position.x;
  out[o + 13] = position.y;
  out[o + 14] = position.z;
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
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float instanceOpacity;\nvarying float vInstanceOpacity;",
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvInstanceOpacity = instanceOpacity;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying float vInstanceOpacity;",
      )
      .replace(
        "#include <color_fragment>",
        "#include <color_fragment>\ndiffuseColor.a *= vInstanceOpacity;",
      );
  };
  let faded = false;
  return {
    capacity,
    mesh,
    material,
    place(i: number, position: T.Vector3, ahead: T.Vector3, scale: number) {
      writePose(matrices, i, position, ahead, scale);
    },
    hide(i: number) {
      matrices.fill(0, i * 16, i * 16 + 16);
    },
    fade(i: number, opacity: number) {
      if (alphas[i] === opacity) return;
      alphas[i] = opacity;
      faded = true;
    },
    commit() {
      mesh.instanceMatrix.needsUpdate = true;
      if (faded) alpha.needsUpdate = true;
      faded = false;
    },
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
      mesh.dispose();
    },
  };
}
export type Fleet = ReturnType<typeof createFleet>;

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
