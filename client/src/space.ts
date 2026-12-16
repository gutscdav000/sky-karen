import * as T from "three";
import { flights, progress, type Flight } from "./data.ts";
import { earthPoint, flightPoint, OrbitCamera } from "./orbit.ts";
import { annotate, globeMaterial, starfield } from "./globe.ts";
import type { Style } from "./styles.ts";
export const orbit = new OrbitCamera();
let style: Style = "blue-hour";
let stars: string | undefined;

const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(42, 1, 0.001, 100);
const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
document.querySelector("#map")!.append(renderer.domElement);
const overlay = document.querySelector<HTMLCanvasElement>("#traffic")!;
const loader = new T.TextureLoader();
function surface(url: string) {
  const map = loader.load(url);
  map.colorSpace = T.SRGBColorSpace;
  return new T.MeshPhongMaterial({ map, shininess: 5, specular: 0x223344 });
}
const night = surface("/night.jpg");
const earth = new T.Mesh<T.SphereGeometry, T.Material>(
  new T.SphereGeometry(1, 192, 128),
  night,
);
scene.add(earth, new T.AmbientLight(0xffffff, 1.9));
const sun = new T.DirectionalLight(0xfff6e2, 2.2);
scene.add(sun);
const atmosphere = new T.Mesh(
  new T.SphereGeometry(1.014, 128, 96),
  new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: T.AdditiveBlending,
    vertexShader:
      "varying float glow;void main(){vec4 p=modelViewMatrix*vec4(position,1.); glow=pow(1.-max(0.,dot(normalize(normalMatrix*normal),normalize(-p.xyz))),3.);gl_Position=projectionMatrix*p;}",
    fragmentShader:
      "varying float glow;void main(){gl_FragColor=vec4(.24,.67,1.,glow*.85);}",
  }),
);
scene.add(atmosphere);
// Local aircraft axes are +Z forward and +Y up.
const trim = new T.MeshStandardMaterial();
function aircraft() {
  const plane = new T.Group();
  const paint = new T.MeshStandardMaterial({ color: 0xf5fbff });
  function pod(
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    mat = paint,
  ) {
    const body = new T.Mesh(new T.SphereGeometry(1, 24, 16), mat);
    body.position.set(x, y, z);
    body.scale.set(a, b, c);
    plane.add(body);
  }
  pod(0, 0, 0, 0.103, 0.11, 1);
  pod(0, 0.041, 0.838, 0.067, 0.038, 0.078, trim);
  for (const side of [-1, 1]) {
    for (const [span, z, width] of [
      [0.91, 0.22, 0.32],
      [0.36, -0.63, 0.17],
    ]) {
      const shape = new T.Shape();
      shape.moveTo(0, z);
      shape.lineTo(side * span, z - span * 0.56);
      shape.lineTo(side * span, z - span * 0.56 - width * 0.26);
      shape.lineTo(0, z - width);
      const wing = new T.Mesh(
        new T.ExtrudeGeometry(shape, { depth: 0.018, bevelEnabled: false }),
        paint,
      );
      wing.rotation.x = Math.PI / 2;
      plane.add(wing);
    }
    pod(side * 0.34, -0.071, 0.035, 0.062, 0.063, 0.16, trim);
    pod(
      side * 0.34,
      -0.071,
      0.16,
      0.05,
      0.05,
      0.023,
      new T.MeshStandardMaterial({ color: 0x18283a }),
    );
  }
  const fin = new T.Shape();
  fin.moveTo(-0.55, 0);
  fin.lineTo(-0.87, 0.34);
  fin.lineTo(-0.98, 0.34);
  fin.lineTo(-0.89, 0);
  const tail = new T.Mesh(
    new T.ExtrudeGeometry(fin, { depth: 0.02, bevelEnabled: false }),
    trim,
  );
  tail.rotation.y = -Math.PI / 2;
  tail.position.x = 0.01;
  plane.add(tail);
  return plane;
}
const model = aircraft();
scene.add(model);
const glyph = document.createElement("canvas");
glyph.width = glyph.height = 64;
const ink = glyph.getContext("2d")!;
ink.translate(32, 32);
ink.scale(2.5, 2.5);
ink.fillStyle = "#ffffff";
ink.fill(
  new Path2D(
    "M0 -12 Q2 -12 2 -7 L2 -3 10 2 10 4 2 2 1.5 8 4 10 4 11 0 10 -4 11 -4 10 -1.5 8 -2 2 -10 4 -10 2 -2 -3 -2 -7 Q-2 -12 0 -12",
  ),
);
const texture = new T.CanvasTexture(glyph);
const markers = flights.map(() => {
  const dot = new T.Sprite(
    new T.SpriteMaterial({
      map: texture,
      sizeAttenuation: false,
      transparent: true,
      depthWrite: false,
    }),
  );
  dot.scale.setScalar(0.014);
  scene.add(dot);
  return dot;
});
const route = new T.Group();
scene.add(route);
let current: Flight | undefined,
  chase = false,
  azimuth = 0,
  pitch = 0,
  distance = 0;
export function setStyle(next: Style) {
  style = next;
  // Drop the previous map overlay before the first frame of the new style.

  overlay.getContext("2d")!.clearRect(0, 0, overlay.width, overlay.height);
  if (style === "blue-hour" && !stars) {
    stars = starfield();
    document.body.style.setProperty("--stars", stars);
  }
  const palette = palettes[style];
  routePaint.color.set(palette.route);
  ribPaint.color.set(palette.ribs);
  for (const m of markers) m.material.color.set(palette.marker);
  trim.color.set(palette.trim);
  sun.color.set(palette.sun);
  earth.material = night;
}
const palettes = {
  "blue-hour": {
    route: 0x56e4ff,
    ribs: 0x86edff,
    marker: 0xffffff,
    trim: 0x56e4ff,
    sun: 0xc7edff,
  },
  orbit: {
    route: 0x45faff,
    ribs: 0x86edff,
    marker: 0xffdf9b,
    trim: 0xffdf9b,
    sun: 0xfff6e2,
  },
  altitude: {
    route: 0xffb549,
    ribs: 0xffd393,
    marker: 0xffffff,
    trim: 0xffba55,
    sun: 0xffe6bc,
  },
};
export function reset(close: boolean, f: Flight) {
  const returning = chase && !close;
  chase = close;
  overlay.hidden = chase;
  azimuth = 0.55;
  pitch = 0.34;
  distance = 0.19;

  current = undefined;
  layoutCamera();
  if (!close && !returning) orbit.overview(f);
}
export function resize() {
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight, false);
  const ctx = overlay.getContext("2d")!;
  const dpr = renderer.getPixelRatio();
  ctx.canvas.width = innerWidth * dpr;
  ctx.canvas.height = innerHeight * dpr;
  ctx.scale(dpr, dpr);
  layoutCamera();
}
export function layoutCamera() {
  if (!chase) {
    const compact = innerWidth < 760 || innerHeight <= 550;
    const landscape = innerHeight <= 550 && innerWidth >= 560;
    const bounds = compact
      ? {
          left: landscape ? 214 : 12,
          right: innerWidth - (landscape ? 64 : 12),
          top: landscape
            ? 58
            : document.querySelector(".search")!.getBoundingClientRect()
                .bottom + 6,
          bottom:
            document.querySelector("#orbit-controls")!.getBoundingClientRect()
              .top - 6,
        }
      : undefined;
    return orbit.resize(camera, innerWidth, innerHeight, bounds);
  }
  camera.aspect = innerWidth / innerHeight;
  camera.setViewOffset(
    innerWidth,
    innerHeight,
    innerWidth < 760 ? 0 : -innerWidth * 0.09,
    innerWidth < 760 ? innerHeight * 0.1 : 0,
    innerWidth,
    innerHeight,
  );
}
export function rotate(dx: number, dy: number) {
  if (!chase) return orbit.drag(dx, dy);
  azimuth += dx * 0.009;
  pitch = T.MathUtils.clamp(pitch + dy * 0.008, 0.025, 1.55);
}
export function zoom(factor: number, x?: number, y?: number) {
  if (!chase) return orbit.zoom(factor, x, y);
  distance = T.MathUtils.clamp(distance / factor, 0.07, 2);
}
function location(f: Flight, p: number) {
  return flightPoint(f, p, chase ? 12 : 60);
}
function rebuild(f: Flight) {
  for (const m of route.children) (m as T.Mesh).geometry.dispose();
  route.clear();
  const points = Array.from({ length: 201 }, (_, i) => location(f, i / 200));
  const line = new T.Mesh(
    new T.TubeGeometry(
      new T.CatmullRomCurve3(points),
      300,
      chase ? 0.00032 : 0.003,
      6,
    ),
    routePaint,
  );
  route.add(line);
  const ribs = points.flatMap((v, i) =>
    i % 5 ? [] : [v, v.clone().normalize()],
  );
  route.add(
    new T.LineSegments(new T.BufferGeometry().setFromPoints(ribs), ribPaint),
  );
  current = f;
}
const routePaint = new T.MeshBasicMaterial({ color: 0x45faff }),
  ribPaint = new T.LineBasicMaterial({
    color: 0x86edff,
    transparent: true,
    opacity: 0.54,
  });
// Tube UV.x tracks distance along the route. Dash only its remaining portion.
const routeProgress = { value: 1 };
routePaint.onBeforeCompile = (shader) => {
  shader.uniforms.progress = routeProgress;
  shader.vertexShader =
    "varying float along;\n" +
    shader.vertexShader.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\nalong=uv.x;",
    );
  shader.fragmentShader =
    "varying float along;uniform float progress;\n" +
    shader.fragmentShader.replace(
      "void main() {",
      "void main() { if(along>progress && fract(along*32.)>.52)discard;",
    );
};
const ray = new T.Raycaster();
export function hit(x: number, y: number) {
  ray.setFromCamera(
    new T.Vector2((x / innerWidth) * 2 - 1, 1 - (y / innerHeight) * 2),
    camera,
  );
  const obj = ray.intersectObjects(
    [earth, ...markers.filter((m) => m.visible)],
    false,
  )[0]?.object;
  return flights[markers.findIndex((m) => m === obj && m.visible)];
}
export function render(t: number, f: Flight) {
  if (current !== f) rebuild(f);
  const p = progress(f, t),
    pos = location(f, p),
    up = pos.clone().normalize();
  const front = earthPoint(f.path(p + 0.001))
    .sub(up)
    .normalize();
  const side = up.clone().cross(front).normalize();
  model.quaternion.setFromRotationMatrix(
    new T.Matrix4().makeBasis(side, up, side.clone().cross(up)),
  );
  model.position.copy(pos);

  let tilt = 0;
  if (chase) {
    const horizontal = front
      .clone()
      .multiplyScalar(-Math.cos(azimuth))
      .addScaledVector(side, Math.sin(azimuth));
    camera.position
      .copy(pos)
      .addScaledVector(up, distance * Math.sin(pitch))
      .addScaledVector(horizontal, distance * Math.cos(pitch));
    camera.up
      .copy(up)
      .multiplyScalar(Math.cos(pitch))
      .addScaledVector(horizontal, -Math.sin(pitch));
    camera.lookAt(pos);
    sun.position.copy(up).addScaledVector(side, 1.2);
  } else {
    tilt = orbit.apply(camera);
    sun.position
      .copy(camera.position)
      .normalize()
      .addScaledVector(camera.up, 0.7);
  }
  // Bound the model size as the camera approaches short routes.
  model.scale.setScalar(
    chase ? 0.018 : Math.min(0.052, camera.position.distanceTo(pos) * 0.033),
  );
  camera.updateMatrixWorld();
  markers.forEach((m, i) => {
    const other = flights[i],
      phase = progress(other, t);
    m.visible = !chase && other !== f;
    if (!m.visible) return;
    m.position.copy(location(other, phase));
    const direction = location(other, phase + 0.0001)
      .project(camera)
      .sub(m.position.clone().project(camera));
    m.material.rotation = Math.atan2(-direction.x * camera.aspect, direction.y);
  });
  routeProgress.value = style === "blue-hour" ? p : 1;
  if (style !== "orbit") earth.material = globeMaterial(style) ?? night;
  if (!chase) annotate(camera, style, f, t);
  renderer.render(scene, camera);
  return tilt;
}
