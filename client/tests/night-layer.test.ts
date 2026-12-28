import * as T from "three";
import { expect, test } from "vitest";
import { nightLayer } from "../src/rendering/globe/night.ts";

function setup() {
  const earth = new T.Mesh(new T.SphereGeometry(), new T.MeshBasicMaterial());
  const lights = new T.Texture();
  const layer = nightLayer(earth, lights);
  const mesh = earth.children[0] as T.Mesh<T.SphereGeometry, T.ShaderMaterial>;
  return { earth, lights, layer, mesh, uniforms: mesh.material.uniforms };
}

test("switching styles reuses one overlay, the earth geometry and the lights", () => {
  const { earth, lights, layer, mesh, uniforms } = setup();
  expect(mesh.visible).toBe(false);
  for (const [style, lift, opacity, gain] of [
    ["blue-hour", [0.14, 0.18, 0.21], 0.76, 1.65],
    ["orbit", [0.16, 0.19, 0.22], 0.72, 1.75],
    ["altitude", [0.09, 0.09, 0.075], 0.82, 1.5],
  ] as const) {
    layer.update(new T.Vector3(1, 0, 0), style);
    expect(mesh.visible).toBe(true);
    expect(earth.children).toHaveLength(1);
    expect(mesh.geometry).toBe(earth.geometry);
    expect(uniforms.lights.value).toBe(lights);
    expect(uniforms.dayLift?.value.toArray()).toEqual(lift);
    expect(uniforms.opacity.value).toBe(opacity);
    expect(uniforms.gain.value).toBe(gain);
    expect(uniforms.bakedLights?.value).toBe(style !== "altitude");
  }
  layer.update(undefined, "altitude");
  expect(mesh.visible).toBe(false);
});

test("twilight ends at solar depressions of 6, 12 and 18 degrees", () => {
  const { uniforms } = setup();
  const limits = uniforms.twilight?.value.toArray();
  expect(limits).toBeDefined();
  expect(limits[0]).toBeCloseTo(0.104528, 5);
  expect(limits[1]).toBeCloseTo(0.207912, 5);
  expect(limits[2]).toBeCloseTo(0.309017, 5);
});
