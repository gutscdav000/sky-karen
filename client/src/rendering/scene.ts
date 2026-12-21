import type { createLocal, Status } from "./basemap/local.ts";
import * as T from "three";
import {
  flightTrack,
  samplePlan,
  type AirPoint,
  type Flight,
} from "../data.ts";
import {
  airPoint,
  headingVector,
  OrbitCamera,
  positionPoint,
} from "./camera/orbit.ts";
import {
  boxAround,
  CHASE_BOX_HALF_DEG,
  visibleHalfAngle,
} from "./camera/view-box.ts";
import type { BBox, ChaseDamping } from "../domain/source.ts";
import type { Position } from "../domain/flight.ts";
import { METRES_PER_FOOT } from "../domain/earth.ts";
import { ChaseSmoother } from "../motion/chase.ts";
import {
  disposeSurfaces,
  annotate,
  globeMaterial,
  starfield,
} from "./globe/globe.ts";
import type { Style } from "./themes/styles.ts";

import { aircraft } from "./aircraft/model.ts";
import { localJets } from "./aircraft/local-jets.ts";
import { globeHeight } from "./height.ts";
import { sceneFleet } from "./aircraft/fleet.ts";
import type { Trace } from "../domain/trace.ts";
import {
  joinPoints,
  pathFrame,
  splitAntimeridian,
  tracePaths,
  type PathPoint,
} from "./trace/path.ts";
import { arcLine, joinLine, traceLines } from "./trace/mesh.ts";
import {
  routeSegments,
  type RoutePlan,
  type RouteSegments,
} from "../features/route-line/route.ts";

/** Flight mode: the join from the last trace position to the live position. */
export interface JoinEnds {
  from: AirPoint;
  to: AirPoint;
}
export type Bounds = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};
export type Scene = ReturnType<typeof createScene>;
type LocalMap = ReturnType<typeof createLocal>;

/**
 * The stages of drawing one frame, in this order. `createScene` implements
 * them; the `wrap` option can swap in adapters that time each one.
 */
export interface SceneSteps {
  /**
   * Pass 1 over the aircraft: each one's position at t (for a live source
   * the first call also runs the motion model) as a point on the globe.
   */
  convert(list: readonly Flight[], f: Flight | undefined, t: number): void;
  /**
   * Pass 2 over what `convert` kept: cull off-screen aircraft, keep one per
   * screen cell, pose each jet and upload the instances. `total` is the
   * fleet size to reserve.
   */
  instances(total: number): void;
  /** The 2D overlay drawn over the globe: labels, altitude marks. */
  overlay: typeof annotate;
  /** The close-up map view, which positions and draws every aircraft itself. */
  map(
    local: LocalMap,
    ...args: Parameters<LocalMap["draw"]>
  ): ReturnType<LocalMap["draw"]>;
  /** three.js draws the globe scene. */
  render(): void;
}

const KNOTS_PER_MPS = 3600 / 1852;
export function createScene(
  host: HTMLElement,
  overlay: HTMLCanvasElement,
  getBounds: () => Bounds | undefined,
  container: HTMLDivElement,
  report: (status: Status) => void,
  flights: () => readonly Flight[],
  damping: () => ChaseDamping | undefined = () => undefined,
  wrap: (steps: SceneSteps) => SceneSteps = (steps) => steps,
) {
  const orbit = new OrbitCamera();
  let local: ReturnType<typeof createLocal> | undefined;
  let requested = false,
    disposed = false;
  let mapVisible = false;
  function requestLocal() {
    if (requested) return;
    requested = true;
    report("loading");
    import("./basemap/local.ts")
      .then(({ createLocal }) => {
        if (!disposed) local = createLocal(container, orbit, report);
      })
      .catch(() => report("unavailable"));
  }
  let style: Style = "blue-hour";
  let stars: string | undefined;

  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(42, 1, 0.001, 100);
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
  host.append(renderer.domElement);
  const context = overlay.getContext("2d")!;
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
  let region:
    ReturnType<typeof import("./globe/region.ts").regionLayer> | undefined;
  let preparing = false;
  function regionalSurface(blend: number) {
    if (!preparing && blend > 0) {
      preparing = true;
      import("./globe/region.ts")
        .then(({ regionLayer }) => {
          if (disposed) return;
          region = regionLayer();
          scene.add(region.outlines);
        })
        .catch((error) => {
          console.warn("Regional outlines unavailable", error);
        });
    }
    region?.update(earth.material, style, blend);
    renderer.domElement.dataset.surface =
      region && blend === 1 ? "regional" : "globe";
  }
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
  const model = aircraft(trim);
  scene.add(model);
  let mapJets: ReturnType<typeof localJets> | undefined;
  const cells = new Set<number>();
  const projected = new T.Vector3();
  const visibleJets: Flight[] = [];
  const pool = sceneFleet(scene);
  let fleet = pool.reserve(0);
  // Between the two passes over the aircraft: the ones `convert` kept, their
  // positions, and their globe points (x, y, z each). Reused every frame.
  const kept: Flight[] = [];
  const keptAt: Position[] = [];
  let keptPoints = new Float64Array(0);
  const position = new T.Vector3(),
    ahead = new T.Vector3(),
    up = new T.Vector3(),
    east = new T.Vector3(),
    north = new T.Vector3();
  const route = new T.Group();
  scene.add(route);
  // Flight mode: the tracked aircraft's trace, one line per leg.
  let trace: Trace | undefined,
    paths: PathPoint[][] = [],
    // The legs split at the antimeridian, for the flat local map.
    flatPaths: PathPoint[][] = [],
    lines: ReturnType<typeof traceLines> | undefined,
    linesForChase = false;
  // The dashed join from the trace's end to the live aircraft.
  const join = joinLine();
  scene.add(join.line);
  /** Show the join (only with a trace on screen); mark it on the host for tests. */
  function syncJoin(ends: JoinEnds | undefined) {
    const shown = paths.length ? ends : undefined;
    join.update(shown, chase ? 1 : globeHeight, chase ? 0.0000015 : 0.0002);
    if (shown) host.dataset.traceJoin = "1";
    else if (host.dataset.traceJoin) delete host.dataset.traceJoin;
    return shown;
  }
  // The selected live flight's route line: the flown leg (static), the dim
  // line behind the aircraft and the dashed line ahead (both every frame).
  let plan: RoutePlan | undefined,
    flownPaths: PathPoint[][] = [],
    flownFlat: PathPoint[][] = [],
    flown: ReturnType<typeof traceLines> | undefined,
    flownForChase = false;
  const behindArc = arcLine({
    name: "route-behind",
    color: 0x56e4ff,
    opacity: 0.45,
    dashed: false,
  });
  const aheadArc = arcLine({
    name: "route-ahead",
    color: 0x56e4ff,
    opacity: 0.9,
  });
  scene.add(behindArc.line, aheadArc.line);
  /** The segments of the route line for this frame, or none; marks the host for tests. */
  function syncRoute(
    next: RoutePlan | undefined,
    f: Flight | undefined,
    t: number,
  ): RouteSegments | undefined {
    if (next !== plan) {
      plan = next;
      flown?.dispose();
      flown = undefined;
      flownPaths = next?.flown ? [[...next.flown]] : [];
      flownFlat = flownPaths.flatMap(splitAntimeridian);
    }
    const at = plan && f?.icao24 === plan.icao24 ? f.position(t) : undefined;
    const segments =
      plan && at && (at.opacity ?? 1) > 0 ? routeSegments(plan, at) : undefined;
    const scale = chase ? 1 : globeHeight,
      lift = chase ? 0.0000015 : 0.0002;
    if (flownPaths.length && segments && (!flown || flownForChase !== chase)) {
      flown?.dispose();
      flownForChase = chase;
      flown = traceLines(flownPaths, scale, lift);
      scene.add(flown.group);
    }
    if (flown) flown.group.visible = !!segments;
    behindArc.update(segments?.behind, scale, lift);
    aheadArc.update(segments?.ahead, scale, lift);
    if (segments && plan) {
      host.dataset.routeLine = plan.kind;
      host.dataset.routeAirports = `${plan.route.from.code} ${plan.route.to.code}`;
    } else {
      delete host.dataset.routeLine;
      delete host.dataset.routeAirports;
    }
    return segments;
  }
  /** Show this trace's path, or none. Frees the previous path's GPU resources. */
  function setTrace(next: Trace | undefined) {
    if (next === trace) return;
    trace = next;
    lines?.dispose();
    lines = undefined;
    paths = next ? tracePaths(next) : [];
    flatPaths = paths.flatMap(splitAntimeridian);
    if (paths.length) host.dataset.traceLegs = String(paths.length);
    else delete host.dataset.traceLegs;
  }
  /** Build the trace lines for the current camera (chase draws true height). */
  function syncTrace() {
    if (!paths.length || (lines && linesForChase === chase)) return;
    lines?.dispose();
    linesForChase = chase;
    // Lift surface points over the globe's facets; in chase, by about 10 m.
    lines = traceLines(
      paths,
      chase ? 1 : globeHeight,
      chase ? 0.0000015 : 0.0002,
    );
    scene.add(lines.group);
  }
  /** Fit every leg of the shown trace on screen. */
  function frameTrace(animate: boolean) {
    if (!paths.length) return;
    const { center, points, radiusDeg } = pathFrame(paths);
    // A path round much of the globe: show the whole globe over its middle.
    if (radiusDeg > 70) orbit.overview([center]);
    else orbit.frame(points, animate, performance.now(), center);
  }
  let current: Flight | undefined,
    chase = false,
    azimuth = 0,
    pitch = 0,
    zoomScale = 1;
  function setStyle(next: Style) {
    style = next;
    // Drop the previous map overlay before the first frame of the new style.

    overlay.getContext("2d")!.clearRect(0, 0, overlay.width, overlay.height);
    if (style === "blue-hour" && !stars) {
      stars = starfield();
      host.style.setProperty("--stars", stars);
    }
    const palette = palettes[style];
    routePaint.color.set(palette.route);
    ribPaint.color.set(palette.ribs);
    chasePaint.color.set(palette.route);
    behindArc.material.color.set(palette.route);
    aheadArc.material.color.set(palette.route);
    trim.color.set(palette.trim);
    sun.color.set(palette.sun);
    earth.material = night;
  }
  const palettes = {
    "blue-hour": {
      route: 0x56e4ff,
      ribs: 0x86edff,
      trim: 0x56e4ff,
      sun: 0xc7edff,
    },
    orbit: {
      route: 0x45faff,
      ribs: 0x86edff,
      trim: 0xffdf9b,
      sun: 0xfff6e2,
    },
    altitude: {
      route: 0xffb549,
      ribs: 0xffd393,
      trim: 0xffba55,
      sun: 0xffe6bc,
    },
  };
  // Display smoothing of the chased aircraft (live sources only).
  let smoother: ChaseSmoother | undefined;
  let smoothedFor: Flight["icao24"] | undefined;
  let smoothedAt = 0;
  // Where the chased aircraft was last drawn, to frame it if it disappears.
  let lastChased: Position | undefined;
  // Leaving chase: blend from the chase camera to the orbit camera.
  let exit:
    | { from: T.Vector3; turn: T.Quaternion; near: number; start: number }
    | undefined;
  const EXIT_MS = 900;
  function reset(close: boolean, f: Flight | undefined, t: number) {
    const returning = chase && !close;
    smoother?.reset();
    exit =
      returning && !matchMedia("(prefers-reduced-motion: reduce)").matches
        ? {
            from: camera.position.clone(),
            turn: camera.quaternion.clone(),
            near: camera.near,
            start: performance.now(),
          }
        : undefined;
    // The chased aircraft disappeared: look at where it was last drawn.
    if (returning && !f && lastChased) orbit.frame([lastChased], false);
    lastChased = undefined;
    chase = close;
    overlay.hidden = chase;
    azimuth = 0.55;
    pitch = 0;
    zoomScale = 1;
    camera.near = close ? 0.000004 : 0.001;

    current = undefined;
    layoutCamera();
    if (!close && !returning)
      orbit.overview(
        f ? flightTrack(f, t) : [{ lon: 0, lat: 30, altitude: 0 }],
      );
  }
  function resize() {
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setSize(innerWidth, innerHeight, false);
    const ctx = overlay.getContext("2d")!;
    const dpr = renderer.getPixelRatio();
    ctx.canvas.width = innerWidth * dpr;
    ctx.canvas.height = innerHeight * dpr;
    ctx.scale(dpr, dpr);
    layoutCamera();
  }
  function layoutCamera() {
    if (!chase) {
      const bounds = getBounds();
      return orbit.resize(camera, innerWidth, innerHeight, bounds);
    }
    const bounds = getBounds();
    const offsetX = bounds
      ? (innerWidth - bounds.left - bounds.right) / 2
      : -innerWidth * 0.09;
    const offsetY = bounds ? (innerHeight - bounds.top - bounds.bottom) / 2 : 0;
    camera.setViewOffset(
      innerWidth,
      innerHeight,
      offsetX,
      offsetY,
      innerWidth,
      innerHeight,
    );
  }
  function rotate(dx: number, dy: number) {
    if (!chase) return orbit.drag(dx, dy);
    azimuth += dx * 0.009;
    pitch = T.MathUtils.clamp(pitch + dy * 0.008, -0.5, 1.4);
  }
  function zoom(factor: number, x?: number, y?: number) {
    if (!chase) return orbit.zoom(factor, x, y);
    zoomScale = T.MathUtils.clamp(zoomScale / factor, 0.45, 8);
  }
  function location(point: AirPoint) {
    return airPoint(point, chase ? 1 : globeHeight);
  }
  function rebuild(f: Flight | undefined) {
    for (const m of route.children) (m as T.Mesh).geometry.dispose();
    route.clear();
    current = f;
    // Draw a route only when the source knows the whole trajectory.
    if (!f?.plan) return;
    const points = samplePlan(f.plan, 200).map(location);
    if (chase) {
      const geometry = new T.BufferGeometry().setFromPoints(points);
      geometry.setAttribute(
        "routeFraction",
        new T.Float32BufferAttribute(
          points.map((_, i) => i / (points.length - 1)),
          1,
        ),
      );
      route.add(new T.Line(geometry, chasePaint));
    } else {
      route.add(
        new T.Mesh(
          new T.TubeGeometry(new T.CatmullRomCurve3(points), 300, 0.003, 6),
          routePaint,
        ),
      );
    }
    const ribs = points.flatMap((v, i) =>
      i % 5 ? [] : [v, v.clone().normalize()],
    );
    route.add(
      new T.LineSegments(new T.BufferGeometry().setFromPoints(ribs), ribPaint),
    );
  }
  const routePaint = new T.MeshBasicMaterial({ color: 0x45faff }),
    chasePaint = new T.LineBasicMaterial({ color: 0x45faff }),
    ribPaint = new T.LineBasicMaterial({
      color: 0x86edff,
      transparent: true,
      opacity: 0.54,
    });
  // Dash only the remaining portion of the selected route.
  const routeProgress = { value: 1 };
  function dashRoute(
    shader: Parameters<typeof routePaint.onBeforeCompile>[0],
    fraction: string,
    attributes = "",
  ) {
    shader.uniforms.progress = routeProgress;
    shader.vertexShader =
      attributes +
      "varying float along;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>\nalong=${fraction};`,
      );
    shader.fragmentShader =
      "varying float along;uniform float progress;\n" +
      shader.fragmentShader.replace(
        "void main() {",
        "void main() { if(along>progress && fract(along*32.)>.52)discard;",
      );
  }
  // Keep the curve in 3D, but cap its diameter at three CSS pixels.
  const pixelScale = { value: 0 };
  routePaint.onBeforeCompile = (shader) => {
    dashRoute(shader, "uv.x");
    shader.uniforms.pixelScale = pixelScale;
    shader.vertexShader =
      "uniform float pixelScale;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `vec3 axis=position-normal*0.003;
       float depth=-(modelViewMatrix*vec4(axis,1.)).z;
       vec3 transformed=axis+normal*min(0.003,depth*pixelScale);`,
      );
  };
  chasePaint.onBeforeCompile = (shader) =>
    dashRoute(shader, "routeFraction", "attribute float routeFraction;\n");
  const ray = new T.Raycaster();
  function hit(x: number, y: number) {
    if (chase) return;
    if (mapVisible) return local?.hit(x, y);
    ray.setFromCamera(
      new T.Vector2((x / innerWidth) * 2 - 1, 1 - (y / innerHeight) * 2),
      camera,
    );
    if (!fleet.mesh.visible) return;
    const first = ray.intersectObjects([earth, fleet.mesh], false)[0];
    if (first?.object !== fleet.mesh || first.instanceId === undefined) return;
    return visibleJets[first.instanceId];
  }
  /** The area in view for a live feed's bbox, or null for the whole world. */
  function viewBox(f: Flight | undefined, t: number): BBox | null {
    if (chase && f) {
      const p = f.position(t);
      return boxAround(p.lon, p.lat, CHASE_BOX_HALF_DEG);
    }
    const { lon, lat, range, tilt } = orbit.pose;
    const half = Math.atan(
      Math.tan(T.MathUtils.degToRad(camera.fov / 2)) *
        Math.hypot(1, camera.aspect),
    );
    return boxAround(
      T.MathUtils.radToDeg(lon),
      T.MathUtils.radToDeg(lat),
      T.MathUtils.radToDeg(visibleHalfAngle(range, Math.min(1.5, half + tilt))),
    );
  }
  function render(
    t: number,
    f: Flight | undefined,
    ends?: JoinEnds,
    routeLine?: RoutePlan,
  ) {
    const list = flights();
    syncTrace();
    const joined = syncJoin(ends);
    const segments = syncRoute(routeLine, f, t);
    const routeEnds = segments ? plan?.route : undefined;
    const tilt = chase
      ? 0
      : orbit.apply(camera, performance.now(), !local?.loaded);
    if (!chase) blendExit();
    mapVisible = false;
    if (!chase && orbit.prepareMap) {
      requestLocal();
      local?.prepare(style);
      mapVisible = orbit.local && !!local?.loaded;
    }
    // Keep the transparent WebGL canvas over MapLibre for close-up jets.
    renderer.domElement.toggleAttribute("data-local-jets", mapVisible);
    if (mapVisible && local) {
      container.dataset.mode = "map";
      mapJets ??= localJets(renderer);
      steps.map(
        local,
        context,
        t,
        f,
        list,
        style,
        mapJets,
        flatPaths,
        joined ? splitAntimeridian(joinPoints(joined.from, joined.to)) : [],
        segments && routeEnds
          ? {
              flown: flownFlat,
              behind: segments.behind
                ? splitAntimeridian(
                    joinPoints(segments.behind.from, segments.behind.to),
                  )
                : [],
              ahead: splitAntimeridian(
                joinPoints(segments.ahead.from, segments.ahead.to),
              ),
              airports: [routeEnds.from, routeEnds.to],
            }
          : undefined,
      );
      return tilt;
    }
    pixelScale.value =
      (3 * Math.tan(T.MathUtils.degToRad(camera.fov / 2))) / innerHeight;
    if (current !== f) rebuild(f);
    model.visible = !!f;
    if (!f) {
      sun.position
        .copy(camera.position)
        .normalize()
        .addScaledVector(camera.up, 0.7);
      container.dataset.mode = "hidden";
      earth.visible = atmosphere.visible = true;
      steps.convert(list, undefined, t);
      steps.instances(list.length);
      routeProgress.value = 1;
      if (style !== "orbit") earth.material = globeMaterial(style) ?? night;
      regionalSurface(orbit.regionBlend);
      steps.overlay(
        context,
        camera,
        style,
        undefined,
        list,
        t,
        orbit.regionBlend,
      );
      steps.render();
      return tilt;
    }
    const { now, cameraHeading } = chasePose(f, t);
    // An aircraft that just left the feed has no drawable position.
    model.visible = (now.opacity ?? 1) > 0;
    const point: [number, number] = [now.lon, now.lat],
      pos = location(now),
      up = pos.clone().normalize();
    const front = headingVector(now.lon, now.heading, up);
    const side = up.clone().cross(front).normalize();
    model.quaternion.setFromRotationMatrix(
      new T.Matrix4().makeBasis(side, up, side.clone().cross(up)),
    );
    model.position.copy(pos);

    let chaseGround = false;
    if (chase) {
      // In globe units, the baseline is about 1 km at the runway.
      const baseline = 0.00016 + 1.35 * (pos.length() - 1);
      const distance = baseline * zoomScale;
      const height = now.altitude;
      // Keep the globe near the poles, outside the chase basemap's coverage.
      const canUseBasemap = Math.abs(point[1]) < 80;
      const nearGround = height <= 5000 && canUseBasemap;
      const angle = T.MathUtils.clamp(
        pitch +
          T.MathUtils.lerp(
            0.65,
            0.19,
            T.MathUtils.smoothstep(height, 3000, 10000),
          ),
        // Match the MapLibre pitch limit so the map and aircraft stay aligned.
        nearGround ? T.MathUtils.degToRad(20) : T.MathUtils.degToRad(5),
        1.55,
      );
      // The camera heading lags the aircraft's, so turns and corrections stay calm.
      const behind = headingVector(now.lon, cameraHeading, up);
      const beside = up.clone().cross(behind).normalize();
      const horizontal = behind
        .multiplyScalar(-Math.cos(azimuth))
        .addScaledVector(beside, Math.sin(azimuth));
      camera.position
        .copy(pos)
        .addScaledVector(up, distance * Math.sin(angle))
        .addScaledVector(horizontal, distance * Math.cos(angle));
      camera.up
        .copy(up)
        .multiplyScalar(Math.cos(angle))
        .addScaledVector(horizontal, -Math.sin(angle));
      camera.lookAt(pos);
      sun.position.copy(up).addScaledVector(side, 1.2);
      model.scale.setScalar(baseline * 0.07);

      if (canUseBasemap) {
        requestLocal();
        const longitude = T.MathUtils.degToRad(point[0]);
        const east = new T.Vector3(
          -Math.sin(longitude),
          0,
          -Math.cos(longitude),
        );
        const north = up.clone().cross(east);
        const bearing = T.MathUtils.radToDeg(
          Math.atan2(-horizontal.dot(east), -horizontal.dot(north)),
        );
        const view = camera.view!;
        chaseGround =
          local?.drawChase(
            {
              center: point,
              elevation: height * METRES_PER_FOOT,
              distance,
              pitch: 90 - T.MathUtils.radToDeg(angle),
              bearing,
              offsetX: view.offsetX,
              offsetY: view.offsetY,
            },
            style,
          ) ?? false;
      }
    } else {
      sun.position
        .copy(camera.position)
        .normalize()
        .addScaledVector(camera.up, 0.7);
    }
    if (!chase) {
      // Bound the model size as the camera approaches short routes.
      model.scale.setScalar(
        Math.min(0.052, camera.position.distanceTo(pos) * 0.033),
      );
    }
    container.dataset.mode = chaseGround ? "chase" : "hidden";
    earth.visible = atmosphere.visible = !chaseGround;
    const ribs = route.children[1];
    if (ribs) ribs.visible = !chase || style === "altitude";
    steps.convert(list, f, t);
    steps.instances(list.length);
    routeProgress.value =
      style === "blue-hour" && f.plan ? f.plan.progress(t) : 1;
    if (style !== "orbit") earth.material = globeMaterial(style) ?? night;
    regionalSurface(chase ? 0 : orbit.regionBlend);
    if (!chase)
      steps.overlay(
        context,
        camera,
        style,
        f,
        list,
        t,
        orbit.regionBlend,
        routeEnds,
      );
    steps.render();
    return tilt;
  }
  /**
   * The pose to draw the selected aircraft at. In chase, a live source's
   * aircraft is smoothed (see ChaseSmoother) and the camera heading lags it.
   */
  function chasePose(
    f: Flight,
    t: number,
  ): { now: Position; cameraHeading: number } {
    const now = f.position(t);
    const config = chase ? damping() : undefined;
    if (!config) {
      smoothedFor = undefined;
      return { now, cameraHeading: now.heading };
    }
    smoother ??= new ChaseSmoother(config);
    smoother.configure(config);
    if (smoothedFor !== f.icao24) {
      smoother.reset();
      smoothedFor = f.icao24;
    }
    const pose = smoother.step(
      {
        lat: now.lat,
        lon: now.lon,
        alt: now.altitude * METRES_PER_FOOT,
        speed: (now.speed ?? 0) / KNOTS_PER_MPS,
        heading: now.heading,
        vr: ((now.verticalRate ?? 0) * METRES_PER_FOOT) / 60,
        stale: now.phase === "stale",
      },
      t - smoothedAt,
    );
    smoothedAt = t;
    const drawn: Position = {
      ...now,
      lat: pose.lat,
      lon: pose.lon,
      // The smoothed pose moved off the model's unit vector.
      unit: undefined,
      altitude: pose.alt / METRES_PER_FOOT,
      heading: pose.heading,
    };
    lastChased = drawn;
    return { now: drawn, cameraHeading: pose.cameraHeading };
  }
  /** After chase ends, move the camera from the chase view to the orbit view. */
  function blendExit() {
    if (!exit) return;
    const k = T.MathUtils.smoothstep(
      performance.now() - exit.start,
      0,
      EXIT_MS,
    );
    const near = 0.001;
    if (k >= 1) {
      exit = undefined;
      camera.near = near;
      camera.updateProjectionMatrix();
      return;
    }
    // Swing around the globe centre and zoom out geometrically, so the
    // camera does not cut through the Earth or rush the first metres.
    const to = camera.position.clone();
    const r0 = exit.from.length(),
      r1 = to.length();
    const dir = new T.Vector3()
      .copy(exit.from)
      .normalize()
      .lerp(to.clone().normalize(), k)
      .normalize();
    camera.position.copy(dir).multiplyScalar(r0 * (r1 / r0) ** k);
    camera.quaternion.slerpQuaternions(exit.turn, camera.quaternion, k);
    camera.near = exit.near * (near / exit.near) ** k;
    camera.updateProjectionMatrix();
  }
  /** Pass 1: see `SceneSteps.convert`. */
  function convert(list: readonly Flight[], f: Flight | undefined, t: number) {
    kept.length = keptAt.length = 0;
    if (chase) return;
    if (keptPoints.length < list.length * 3)
      keptPoints = new Float64Array(
        Math.max(list.length * 3, keptPoints.length * 2),
      );
    for (let i = 0; i < list.length; i++) {
      const other = list[i];
      if (other === f) continue;
      const there = other.position(t);
      // Live aircraft fade in when they appear and out when their data is stale.
      if ((there.opacity ?? 1) <= 0) continue;
      positionPoint(there, globeHeight, position);
      const k = kept.length * 3;
      keptPoints[k] = position.x;
      keptPoints[k + 1] = position.y;
      keptPoints[k + 2] = position.z;
      kept.push(other);
      keptAt.push(there);
    }
  }

  /** Pass 2: see `SceneSteps.instances`. */
  function instances(total: number) {
    camera.updateMatrixWorld();
    fleet = pool.reserve(total);
    cells.clear();
    visibleJets.length = 0;

    const pixels =
      (2 * Math.tan(T.MathUtils.degToRad(camera.fov / 2))) / innerHeight;
    const size = T.MathUtils.clamp(innerHeight * 0.025, 18, 30);
    fleet.mesh.visible = !chase;

    if (!chase) {
      for (let i = 0; i < kept.length; i++) {
        const other = kept[i];
        const there = keptAt[i];
        position.set(
          keptPoints[i * 3],
          keptPoints[i * 3 + 1],
          keptPoints[i * 3 + 2],
        );
        const distance = camera.position.distanceTo(position);

        // Keep one representative per screen cell, in stable source order.
        projected.copy(position).project(camera);
        if (
          Math.abs(projected.x) > 1.05 ||
          Math.abs(projected.y) > 1.05 ||
          Math.abs(projected.z) > 1
        )
          continue;
        if (position.dot(camera.position) < 1) continue;
        const cell =
          Math.floor((projected.x * innerWidth) / (size * 2.6)) +
          65536 * Math.floor((projected.y * innerHeight) / (size * 2.6));
        if (cells.has(cell)) continue;
        cells.add(cell);
        const index = visibleJets.push(other) - 1;
        fleet.fade(index, there.opacity ?? 1);
        // A point just ahead along the heading, on the local tangent plane.
        // East is up × the polar axis (world +y): no latitude or longitude.
        // At a pole it falls back to -z, the east of longitude 0.
        const heading = there.heading * (Math.PI / 180);
        up.copy(position).normalize();
        east.set(position.z, 0, -position.x);
        if (east.lengthSq() === 0) east.set(0, 0, -1);
        else east.normalize();
        north.copy(up).cross(east);
        ahead
          .copy(position)
          .addScaledVector(north, 0.0001 * Math.cos(heading))
          .addScaledVector(east, 0.0001 * Math.sin(heading));

        fleet.place(index, position, ahead, distance * pixels * size);
      }
      fleet.mesh.count = visibleJets.length;
      fleet.commit();
    }
  }

  const steps = wrap({
    convert,
    instances,
    overlay: annotate,
    map: (local, ...args) => local.draw(...args),
    render: () => renderer.render(scene, camera),
  });

  /** What the camera shows: the globe, a region, the close-up map or a chase. */
  function view(): "globe" | "region" | "map" | "chase" {
    if (chase) return "chase";
    if (mapVisible) return "map";
    return orbit.regionBlend > 0 ? "region" : "globe";
  }

  function dispose() {
    disposed = true;
    lines?.dispose();
    flown?.dispose();
    join.dispose();
    behindArc.dispose();
    aheadArc.dispose();
    mapJets?.dispose();
    local?.dispose();
    region?.dispose();
    pool.dispose();
    scene.traverse((object) => {
      if (object instanceof T.Mesh || object instanceof T.Line) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });

    night.map?.dispose();
    night.dispose();

    disposeSurfaces();
    renderer.dispose();
    renderer.domElement.remove();
  }
  return {
    orbit,
    resize,
    layoutCamera,
    zoom,
    rotate,
    setStyle,
    reset,
    hit,
    render,
    view,
    viewBox,
    setTrace,
    frameTrace,
    dispose,
  };
}
