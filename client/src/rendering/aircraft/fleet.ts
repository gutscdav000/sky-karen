import * as T from "three";

import { jetGeometry, lightTexture, type FleetView } from "./views.ts";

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
export function createFleet(
  capacity: number,
  glyph: T.Texture,
  view: FleetView = "classic",
  detailed = false,
) {
  const light =
    view === "lights" || view === "flow" ? lightTexture(view === "flow") : null;
  const geometry =
    view === "jets" ? jetGeometry(detailed) : new T.PlaneGeometry(1, 1);
  // Anchor the bright head of a streak at the reported position.
  if (view === "flow") geometry.translate(0, -0.375, 0);
  const facing = new T.Matrix4();
  const material =
    view === "jets"
      ? new T.MeshPhongMaterial({
          vertexColors: true,
          side: T.DoubleSide,
          transparent: true,
          shininess: 24,
        })
      : new T.MeshBasicMaterial({
          map: light ?? glyph,
          transparent: true,
          depthWrite: false,
        });
  const mesh = new T.InstancedMesh(geometry, material, capacity);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  // Instances move every frame, so skip culling and give raycasts a fixed bound
  // that holds every altitude the globe can show.
  mesh.frustumCulled = false;
  mesh.boundingSphere = new T.Sphere(new T.Vector3(), 2);
  const matrices = mesh.instanceMatrix.array as Float32Array;
  const colors = new Float32Array(capacity * 3).fill(1);
  mesh.instanceColor = new T.InstancedBufferAttribute(colors, 3);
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
  const paint = new T.Color();
  let tinted = false,
    faded = false;
  return {
    capacity,
    mesh,
    material,
    place(i: number, position: T.Vector3, ahead: T.Vector3, scale: number) {
      writePose(matrices, i, position, ahead, scale);
    },
    billboard(i: number, position: T.Vector3, camera: T.Camera, scale: number) {
      facing
        .extractRotation(camera.matrixWorld)
        .scale(up.setScalar(scale))
        .setPosition(position);
      facing.toArray(matrices, i * 16);
    },
    hide(i: number) {
      matrices.fill(0, i * 16, i * 16 + 16);
    },
    fade(i: number, opacity: number) {
      if (alphas[i] === opacity) return;
      alphas[i] = opacity;
      faded = true;
    },
    tint(i: number, color: T.ColorRepresentation) {
      paint.set(color);
      colors[i * 3] = paint.r;
      colors[i * 3 + 1] = paint.g;
      colors[i * 3 + 2] = paint.b;
      tinted = true;
    },
    commit() {
      mesh.instanceMatrix.needsUpdate = true;
      if (tinted) mesh.instanceColor!.needsUpdate = true;
      tinted = false;
      if (faded) alpha.needsUpdate = true;
      faded = false;
    },
    dispose() {
      mesh.geometry.dispose();
      light?.dispose();
      material.dispose();
      mesh.dispose();
    },
  };
}
export type Fleet = ReturnType<typeof createFleet>;
