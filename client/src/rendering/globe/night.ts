import * as T from "three";

/**
 * The night side of the globe: a dark film over the earth's surface, with the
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
    uniforms: { sun: { value: sun }, lights: { value: lights } },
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
      varying vec3 up;
      varying vec2 at;
      void main() {
        // The sine of the Sun's altitude: 0 at sunset, -0.31 at the end of
        // astronomical twilight (18 degrees below the horizon).
        float altitude = dot(normalize(up), sun);
        float night = smoothstep(0., 0.31, -altitude);
        // A cool dusk tint fades out as the city lights take over.
        vec3 dusk = vec3(0.04, 0.08, 0.20) * night * (1. - night);
        vec3 city = texture2D(lights, at).rgb;
        gl_FragColor = vec4(dusk + city * night * 1.35, night * 0.66);
      }`,
  });
  const mesh = new T.Mesh(earth.geometry, material);
  mesh.visible = false;
  earth.renderOrder = -2;
  mesh.renderOrder = -1;
  earth.add(mesh);
  return {
    /** Shade for the Sun over this point of the unit globe, or not at all. */
    update(overhead: T.Vector3 | undefined) {
      mesh.visible = !!overhead;
      if (overhead) sun.copy(overhead);
    },
  };
}
