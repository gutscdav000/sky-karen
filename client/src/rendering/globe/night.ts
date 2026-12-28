import * as T from "three";
import type { Style } from "../themes/styles.ts";

// Additive RGB in display space. Altitude already has bright relief.
const lighting = {
  "blue-hour": {
    dayLift: new T.Vector3(0.14, 0.18, 0.21),
    opacity: 0.76,
    gain: 1.65,
  },
  orbit: {
    dayLift: new T.Vector3(0.16, 0.19, 0.22),
    opacity: 0.72,
    gain: 1.75,
  },
  altitude: {
    dayLift: new T.Vector3(0.09, 0.09, 0.075),
    opacity: 0.82,
    gain: 1.5,
  },
} satisfies Record<
  Style,
  { dayLift: T.Vector3; opacity: number; gain: number }
>;

// Compare sines in the shader so no pixel needs an inverse sine.
const twilight = new T.Vector3().fromArray(
  [6, 12, 18].map((degrees) => Math.sin(T.MathUtils.degToRad(degrees))),
);

/**
 * Daylight, twilight and night on the earth's surface, with the
 * city lights of `lights` (the Black Marble image the globe already loads).
 * Add it to the earth mesh, so that both show and hide together.
 *
 * It uses the earth's own triangles and no depth test: the front of a sphere
 * hides nothing of itself, and a second surface at the same depth would
 * flicker. So it must be drawn straight after the earth, before the rest.
 */
export function nightLayer(
  earth: T.Mesh<T.SphereGeometry, T.Material>,
  lights: T.Texture | null,
) {
  const sun = new T.Vector3(1, 0, 0);
  const material = new T.ShaderMaterial({
    uniforms: {
      sun: { value: sun },
      lights: { value: lights },
      twilight: { value: twilight },
      dayLift: { value: lighting["blue-hour"].dayLift },
      opacity: { value: 0 },
      gain: { value: 0 },
      bakedLights: { value: false },
    },
    // The output is premultiplied: light to add, and how much to darken.
    blending: T.CustomBlending,
    blendSrc: T.OneFactor,
    blendDst: T.OneMinusSrcAlphaFactor,
    depthTest: false,
    depthWrite: false,
    vertexShader: `
      varying vec3 up;
      varying vec2 at;
      void main() {
        up = position;
        at = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      uniform vec3 sun;
      uniform sampler2D lights;
      uniform vec3 twilight, dayLift;
      uniform float opacity, gain;
      uniform bool bakedLights;
      varying vec3 up;
      varying vec2 at;
      void main() {
        // Positive below the horizon. The warm crest marks sunrise/sunset.
        float depth = -dot(normalize(up), sun);
        float day = 1. - smoothstep(-twilight.x, twilight.x, depth);
        float civil = smoothstep(0., twilight.x, depth);
        float night = smoothstep(0., twilight.y, depth);
        float amber = 1. - smoothstep(0., 0.5 * twilight.x, abs(depth));
        float violet = civil * (1. - smoothstep(twilight.x, twilight.z, depth));
        vec3 tint = vec3(0.48, 0.22, 0.075) * amber
                  + vec3(0.13, 0.065, 0.20) * violet;
        vec3 city = texture2D(lights, at).rgb;
        // Blue Hour and Orbit already show Black Marble. Reduce its bright
        // spots in sunlight without dimming the terrain in Altitude.
        float intensity = 3. * sqrt(city.r);
        float dim = bakedLights ? intensity / (1. + intensity) : 0.;
        float shade = mix(dim, opacity, night);
        gl_FragColor = vec4(dayLift * day + tint + city * night * gain, shade);
      }`,
  });
  const mesh = new T.Mesh(earth.geometry, material);
  mesh.visible = false;
  earth.renderOrder = -2;
  mesh.renderOrder = -1;
  earth.add(mesh);
  return {
    /** Shade for the Sun over this point of the unit globe, or not at all. */
    update(overhead: T.Vector3 | undefined, style: Style) {
      mesh.visible = !!overhead;
      if (!overhead) return;
      sun.copy(overhead);
      const { dayLift, opacity, gain } = lighting[style];
      material.uniforms.dayLift.value = dayLift;
      material.uniforms.opacity.value = opacity;
      material.uniforms.gain.value = gain;
      material.uniforms.bakedLights.value = style !== "altitude";
    },
  };
}
