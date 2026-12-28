import type { createLocal, Status } from "./basemap/local.ts";
import * as T from "three";
import { drawnAltitude } from "../domain/ground.ts";
import {
  flightTrack,
  samplePlan,
  type AirPoint,
  type Flight,
} from "../data.ts";
import {
  airPoint,
  positionPoint,
  earthPoint,
  headingVector,
  OrbitCamera,
} from "./camera/orbit.ts";
import { ChasePoser } from "./camera/chase-pose.ts";
import { boxAround, chaseBox, visibleHalfAngle } from "./camera/view-box.ts";
import type { BBox, ChaseDamping } from "../domain/source.ts";
import type { FleetFrame, Position } from "../domain/flight.ts";
import { METRES_PER_FOOT } from "../domain/earth.ts";
import { EMERGENCY_COLOR } from "../domain/emergency.ts";
import { subsolarPoint } from "../domain/sun.ts";
import {
  disposeSurfaces,
  annotate,
  globeMaterial,
  starfield,
} from "./globe/globe.ts";
import { nightLayer } from "./globe/night.ts";
import type { Style } from "./themes/styles.ts";

import { aircraft } from "./aircraft/model.ts";
import { localJets } from "./aircraft/local-jets.ts";
import { sceneFleet } from "./aircraft/fleet.ts";
import { GlobeJets } from "./aircraft/globe-jets.ts";
import type { Trace } from "../domain/trace.ts";
import {
  joinPoints,
  pathFrame,
  splitAntimeridian,
  tracePaths,
  type PathPoint,
} from "./trace/path.ts";
import { arcLine, joinLine, tailLines, traceLines } from "./trace/mesh.ts";
import { CometTail } from "../features/comet-tail/tail.ts";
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
   * the first call also runs the motion model) as a point on the globe. A
   * live source's aircraft come in bulk from its FleetFrame.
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

export function createScene(
  host: HTMLElement,
  overlay: HTMLCanvasElement,
  getBounds: () => Bounds | undefined,
  container: HTMLDivElement,
  report: (status: Status) => void,
  flights: () => readonly Flight[],
  damping: () => ChaseDamping | undefined = () => undefined,
  fleetFrame: (t: number) => FleetFrame | undefined = () => undefined,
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
  const shade = nightLayer(earth, night.map);
  /** Shade the night side at `solar` (Unix seconds), or not; marks the host for tests. */
  function syncNight(solar: number | undefined) {
    if (solar === undefined) {
      shade.update(undefined);
      delete host.dataset.sun;
      return;
    }
    const { lon, lat } = subsolarPoint(solar);
    shade.update(earthPoint([lon, lat]));
    const mark = `${lon.toFixed(1)},${lat.toFixed(1)}`;
    if (host.dataset.sun !== mark) host.dataset.sun = mark;
  }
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
  const pool = sceneFleet(scene);
  let fleet = pool.reserve(0);
  const jets = new GlobeJets();
  const route = new T.Group();
  scene.add(route);
  // Flight mode: the tracked aircraft's trace, one line per leg.
  let trace: Trace | undefined,
    paths: PathPoint[][] = [],
    // The legs split at the antimeridian, for the flat local map.
    flatPaths: PathPoint[][] = [],
    lines: ReturnType<typeof traceLines> | undefined;
  // The dashed join from the trace's end to the live aircraft.
  const join = joinLine();
  scene.add(join.line);
  /** Show the join (only with a trace on screen); mark it on the host for tests. */
  function syncJoin(ends: JoinEnds | undefined) {
    const shown = paths.length ? ends : undefined;
    join.update(shown, heightScale, lineLift());
    if (shown) host.dataset.traceJoin = "1";
    else if (host.dataset.traceJoin) delete host.dataset.traceJoin;
    return shown;
  }
  // The selected live flight's route line: the flown leg (static), the dim
  // line behind the aircraft and the dashed line ahead (both every frame).
  let plan: RoutePlan | undefined,
    flownPaths: PathPoint[][] = [],
    flownFlat: PathPoint[][] = [],
    flown: ReturnType<typeof traceLines> | undefined;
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
  // F-20: the selected live aircraft's last 60 s, from the drawn positions only.
  const tail = new CometTail();
  const tailLine = tailLines(0x56e4ff);
  scene.add(tailLine.line);
  /**
   * Record the selected aircraft as drawn this frame (undefined: none) and
   * return the tail's runs; marks the host for tests.
   */
  function syncTail(f: Flight | undefined, t: number, drawn?: Position) {
    tail.record(f && !f.scrubbed ? f.icao24 : undefined, t, drawn);
    const runs = tail.runs();
    if (runs.length) host.dataset.cometTail = String(runs.length);
    else if (host.dataset.cometTail) delete host.dataset.cometTail;
    return runs;
  }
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
    const lift = lineLift();
    if (flownPaths.length && segments && !flown) {
      flown = traceLines(flownPaths, heightScale, lift);
      scene.add(flown.group);
    }
    if (flown) flown.group.visible = !!segments;
    behindArc.update(segments?.behind, heightScale, lift);
    aheadArc.update(segments?.ahead, heightScale, lift);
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
  /** Build the trace lines for the current camera; see `syncHeights`. */
  function syncTrace() {
    if (!paths.length || lines) return;
    lines = traceLines(paths, heightScale, lineLift());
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
    // Altitudes on screen are this many times true height: chase has true scale.
    heightScale = orbit.heightScale,
    heightsForChase = false,
    azimuth = 0,
    pitch = 0,
    zoomScale = 1;
  /** The selected jet's trim: the style's colour, or the emergency one. */
  function paintTrim(f: Flight | undefined) {
    trim.color.set(f?.emergency ? EMERGENCY_COLOR : palettes[style].trim);
  }
  /** Lift lines on the surface over the globe's facets; in chase, by about 10 m. */
  const lineLift = () => (chase ? 0.0000015 : 0.0002);
  /** Drop the lines built for another height scale or lift. */
  function syncHeights() {
    const next = chase ? 1 : orbit.heightScale;
    if (next === heightScale && heightsForChase === chase) return;
    heightScale = next;
    heightsForChase = chase;
    lines?.dispose();
    flown?.dispose();
    lines = flown = undefined;
    rebuild(current);
  }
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
    tailLine.material.color.set(palette.route);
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
  const poser = new ChasePoser();
  // Where the chased aircraft was last drawn, to frame it if it disappears.
  let lastChased: Position | undefined;
  // Leaving chase: blend from the chase camera to the orbit camera.
  let exit:
    | { from: T.Vector3; turn: T.Quaternion; near: number; start: number }
    | undefined;
  const EXIT_MS = 900;
  function reset(close: boolean, f: Flight | undefined, t: number) {
    const returning = chase && !close;
    poser.reset();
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
  function rebuild(f: Flight | undefined) {
    for (const m of route.children) (m as T.Mesh).geometry.dispose();
    route.clear();
    current = f;
    // Draw a route only when the source knows the whole trajectory.
    if (!f?.plan) return;
    const points = samplePlan(f.plan, 200).map((p) => airPoint(p, heightScale));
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
    return jets.picked(first.instanceId);
  }
  /** The area in view for a live feed's bbox, or null for the whole world. */
  function viewBox(f: Flight | undefined, t: number): BBox | null {
    if (chase && f) return chaseBox(f.position(t));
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
    /** The time of the day/night shading, Unix seconds; none: no shading. */
    solar?: number,
  ) {
    const list = flights();
    const tilt = chase
      ? 0
      : orbit.apply(camera, performance.now(), !local?.loaded);
    syncHeights();
    syncNight(solar);
    syncTrace();
    const joined = syncJoin(ends);
    const segments = syncRoute(routeLine, f, t);
    const routeEnds = segments ? plan?.route : undefined;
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
      tailLine.line.visible = false;
      const tailRuns = syncTail(f, t, f?.position(t));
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
        tailRuns,
      );
      return tilt;
    }
    pixelScale.value =
      (3 * Math.tan(T.MathUtils.degToRad(camera.fov / 2))) / innerHeight;
    if (current !== f) rebuild(f);
    model.visible = !!f;
    paintTrim(f);
    if (!f) {
      syncTail(undefined, t);
      tailLine.line.visible = false;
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
        heightScale,
      );
      steps.render();
      return tilt;
    }
    const { now, cameraHeading, smoothed } = poser.pose(
      f,
      t,
      chase ? damping() : undefined,
    );
    if (smoothed) lastChased = now;
    // The tail ends where the aircraft is drawn: in chase, its smoothed pose.
    tailLine.update(syncTail(f, t, now), heightScale, lineLift());
    // An aircraft that just left the feed has no drawable position.
    model.visible = (now.opacity ?? 1) > 0;
    const point: [number, number] = [now.lon, now.lat],
      pos = positionPoint(now, heightScale),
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
      const height = drawnAltitude(now);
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
        heightScale,
        routeEnds,
      );
    steps.render();
    return tilt;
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
    if (chase) return jets.clear();
    jets.convert(list, f, t, heightScale, fleetFrame(t));
  }

  /** Pass 2: see `SceneSteps.instances`. */
  function instances(total: number) {
    camera.updateMatrixWorld();
    fleet = pool.reserve(total);
    fleet.mesh.visible = !chase;
    if (!chase) jets.place(fleet, camera, innerHeight);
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
    tailLine.dispose();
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
