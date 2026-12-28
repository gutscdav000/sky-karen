import type { localJets } from "../aircraft/local-jets.ts";
import {
  LabelPlacer,
  feetTag,
  mapLabel,
  type LabelItem,
} from "../aircraft/labels.ts";
import { Thinning } from "../aircraft/thinning.ts";
import {
  drawEmergencyRing,
  markedCallsign,
} from "../aircraft/emergency-mark.ts";
import { COMPACT_QUERY } from "../../compact.ts";
import { aboveGround, heightLimit, installDepth } from "./depth.ts";
import {
  aimChase,
  aimLocal,
  CHASE_FOV_DEG,
  type ChaseView,
} from "./chase-camera.ts";
import { pick, type Hit } from "./pick.ts";
import {
  MercatorCoordinate,
  Map as VectorMap,
  setWorkerUrl,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  samplePlan,
  type AirPoint,
  type Airport,
  type Flight,
  type Point,
} from "../../data.ts";
import type { Style } from "../themes/styles.ts";
import type { OrbitCamera } from "../camera/orbit.ts";
import { METRES_PER_FOOT } from "../../domain/earth.ts";
import { EMERGENCY_COLOR } from "../../domain/emergency.ts";
import type { Position } from "../../domain/flight.ts";
import { altitudeColor, cssColor, type PathPoint } from "../trace/path.ts";
import {
  TAIL_OPACITY,
  type TailVertex,
} from "../../features/comet-tail/tail.ts";

/** The selected live flight's route line, its runs split at the antimeridian. */
export interface MapRouteLine {
  /** The flown leg, coloured by altitude like a trace. */
  flown: readonly (readonly PathPoint[])[];
  /** Dim: from the flown leg's end, or the origin, to the aircraft. */
  behind: readonly (readonly PathPoint[])[];
  /** Dashed: from the aircraft to the destination. */
  ahead: readonly (readonly PathPoint[])[];
  /** Origin and destination, labelled. */
  airports: readonly Airport[];
}

// Include the worker in both the Vite dev server and static builds.
setWorkerUrl(workerUrl);

const themes = {
  "blue-hour": {
    land: "#152e4a",
    water: "#061831",
    park: "#174049",
    building: "#34546c",
    runway: "#7eb4d4",
    accent: "#56e4ff",
  },
  orbit: {
    land: "#24262e",
    water: "#0a111e",
    park: "#253933",
    building: "#494752",
    runway: "#ffe0a2",
    accent: "#45faff",
  },
  altitude: {
    land: "#332d2e",
    water: "#101a29",
    park: "#343b32",
    building: "#594640",
    runway: "#f1b976",
    accent: "#ffb549",
  },
};
/** The compact tags: fonts, and the advance of one IBM Plex Mono character. */
/** Segments of the comet tail per stroke: one opacity each. */
const TAIL_STROKE = 6;
const TAG_FONT = 'bold 11px "IBM Plex Mono",monospace';
const TAG_CHAR = 6.6;
const TAG_SMALL_FONT = '10px "IBM Plex Mono",monospace';
const TAG_SMALL_CHAR = 6;
const TAG_HEIGHT = 25;
/** The two lines of a compact tag. */
interface TagText {
  callsign: string;
  altitude: string;
  /** An emergency squawk: in the emergency colour. */
  urgent: boolean;
}
export type Status = "loading" | "ready" | "unavailable";
export function createLocal(
  container: HTMLElement,
  orbit: OrbitCamera,
  report: (status: Status) => void,
) {
  const view = () => orbit.localView(innerWidth, innerHeight);
  const map = new VectorMap({
    container,
    style: "https://tiles.openfreemap.org/styles/dark",
    interactive: false,
    attributionControl: false,
    maxPitch: 85,
    fadeDuration: 0,
    ...view(),
  });
  map.setVerticalFieldOfView(CHASE_FOV_DEG);
  let available = false,
    loaded = false,
    theme: Style | undefined,
    lastView = "";
  let depth: ReturnType<typeof installDepth> | undefined;
  map.on("load", () => {
    depth = installDepth(map, container);
    loaded = true;
    available = true;
    report("ready");
  });
  map.on("error", (event) => {
    if (
      ("sourceId" in event &&
        (event.sourceId === "sky-dem" || event.sourceId === "sky-shading")) ||
      event.error.message.includes("elevation-tiles-prod")
    ) {
      depth?.fallback();
      return;
    }
    available = false;
    report("unavailable");
  });
  map.on("sourcedata", (event) => {
    if (loaded && event.sourceId === "openmaptiles" && event.isSourceLoaded) {
      available = true;
      report("ready");
    }
  });
  function paint(style: Style) {
    const colors = themes[style];
    const fills: Record<string, string> = {
      water: colors.water,
      landuse_park: colors.park,
      building: colors.building,
      "aeroway-area": colors.building,
    };
    for (const layer of map.getStyle().layers) {
      if (layer.id === "sky-buildings")
        map.setPaintProperty(layer.id, "fill-extrusion-color", colors.building);
      if (layer.type === "background")
        map.setPaintProperty(layer.id, "background-color", colors.land);
      if (layer.type === "fill" && fills[layer.id])
        map.setPaintProperty(layer.id, "fill-color", fills[layer.id]);
      if (
        layer.type === "line" &&
        ["aeroway-taxiway", "aeroway-runway"].includes(layer.id)
      )
        map.setPaintProperty(layer.id, "line-color", colors.runway);
      if (
        layer.type === "line" &&
        layer.id.startsWith("highway_") &&
        !layer.id.endsWith("casing")
      )
        map.setPaintProperty(layer.id, "line-color", colors.building);
      if (layer.type === "symbol" && layer.layout?.["text-field"])
        map.setPaintProperty(layer.id, "text-color", "#ccdeef");
    }
    theme = style;
  }
  const hits: Hit<Flight>[] = [];
  function hit(x: number, y: number) {
    return pick(hits, x, y);
  }
  function project([lon, lat]: Point) {
    const center = map.getCenter().lng;
    return map.project([lon + 360 * Math.round((center - lon) / 360), lat]);
  }
  /** `surface`: the point's part on the ground, as `Position.surface`. */
  function sky(
    point: AirPoint,
    ground = project([point.lon, point.lat]),
    surface = 0,
  ) {
    const matrix = depth?.matrix;
    if (
      !matrix ||
      point.altitude <= 0 ||
      map.getPitch() === 0 ||
      ("ground" in point && point.ground) ||
      surface === 1
    )
      return ground;
    const lng =
      point.lon + 360 * Math.round((map.getCenter().lng - point.lon) / 360);
    const loc: Point = [lng, point.lat];
    const terrain = map.queryTerrainElevation(loc) ?? 0;
    const coord = MercatorCoordinate.fromLngLat(loc, terrain);
    const w =
      matrix[3] * coord.x +
      matrix[7] * coord.y +
      matrix[11] * coord.z +
      matrix[15];
    return aboveGround(
      ground,
      (point.altitude * METRES_PER_FOOT - terrain) *
        (1 - surface) *
        coord.meterInMercatorCoordinateUnits(),
      w,
      matrix,
      innerWidth,
      innerHeight,
    );
  }
  let route: AirPoint[] = [],
    current: Flight | undefined;
  function show(camera: Parameters<typeof map.jumpTo>[0], style: Style) {
    const key = JSON.stringify(camera);
    if (key !== lastView) {
      map.jumpTo(camera);
      lastView = key;
    }
    if (loaded && theme !== style) paint(style);
  }
  function prepare(style: Style) {
    const camera = view();
    aimLocal(map);
    depth?.setTerrain(orbit.local && camera.zoom >= 7);
    show(
      { ...camera, bearing: 0, elevation: map.getTerrain() ? undefined : 0 },
      style,
    );
  }
  function drawChase(view: ChaseView, style: Style) {
    depth?.setTerrain(false);
    show(aimChase(map, view, innerHeight), style);
    return available;
  }
  const thin = new Thinning<Flight>();
  const compact = matchMedia(COMPACT_QUERY);
  const placer = new LabelPlacer();
  /**
   * Compact screens: small two-line tags, callsign over altitude, only where
   * they fit (see LabelPlacer).
   */
  function drawTags(
    ctx: CanvasRenderingContext2D,
    items: readonly LabelItem[],
    lines: readonly TagText[],
    selected: number,
    accent: string,
  ) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#081424";
    for (const { index, left, top } of placer.place(
      items,
      selected,
      innerWidth,
    )) {
      const { callsign, altitude, urgent } = lines[index];
      ctx.font = TAG_FONT;
      ctx.fillStyle = urgent
        ? EMERGENCY_COLOR
        : index === selected
          ? accent
          : "#fff";
      ctx.strokeText(callsign, left, top + 10);
      ctx.fillText(callsign, left, top + 10);
      ctx.font = TAG_SMALL_FONT;
      ctx.fillStyle = index === selected ? accent : "#b1cee9";
      ctx.strokeText(altitude, left, top + 22);
      ctx.fillText(altitude, left, top + 22);
    }
  }
  // Each aircraft's position this frame, by list index.
  const positions: Position[] = [];
  let lonLat = new Float64Array(0);
  /** Each aircraft's position, and its count into tiles. */
  function tiles(
    flights: readonly Flight[],
    time: number,
    zoom: number,
    cell: number,
  ) {
    const n = flights.length;
    if (lonLat.length < 2 * n) lonLat = new Float64Array(4 * n);
    positions.length = n;
    for (let i = 0; i < n; i++) {
      const position = (positions[i] = flights[i].position(time));
      const drawn = (position.opacity ?? 1) > 0;
      lonLat[2 * i] = drawn ? position.lon : NaN;
      lonLat[2 * i + 1] = position.lat;
    }
    // Mercator's 512 px world, along a parallel at the equator.
    thin.tiles(n, lonLat, (512 * 2 ** zoom) / 360, cell, (w, s, d) => {
      // The area of the tile's four projected corners (shoelace).
      let area = 0;
      for (let c = 0; c < 4; c++) {
        const p = project(corner(w, s, d, c)),
          q = project(corner(w, s, d, (c + 1) % 4));
        area += p.x * q.y - q.x * p.y;
      }
      return Math.abs(area) / 2;
    });
  }
  function draw(
    ctx: CanvasRenderingContext2D,
    time: number,
    selected: Flight | undefined,
    flights: readonly Flight[],
    style: Style,
    jets: ReturnType<typeof localJets>,
    trace: readonly (readonly PathPoint[])[] = [],
    join: readonly (readonly PathPoint[])[] = [],
    routeLine?: MapRouteLine,
    tail: readonly (readonly TailVertex[])[] = [],
  ) {
    const camera = view();

    const { accent } = themes[style];
    ctx.save();
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (current !== selected) {
      current = selected;
      route = selected?.plan ? samplePlan(selected.plan, 256) : [];
    }
    ctx.beginPath();
    let prev: number | undefined;
    for (const point of route) {
      const { x, y } = sky(point);
      if (prev === undefined || Math.abs(x - prev) > 256 * 2 ** camera.zoom)
        ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      prev = x;
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = accent;
    ctx.setLineDash([6, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
    drawTrace(ctx, trace, 256 * 2 ** camera.zoom);
    drawJoin(ctx, join);
    if (routeLine)
      drawRouteLine(ctx, routeLine, accent, 256 * 2 ** camera.zoom);
    drawTail(ctx, tail, accent, 256 * 2 ** camera.zoom);
    hits.length = 0;
    ctx.font = 'bold 12px "IBM Plex Mono",monospace';
    ctx.lineJoin = "round";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.setLineDash([]);
    const base = jets.begin(flights.length, camera.zoom, camera.pitch);
    // Skip expensive terrain and telemetry lookups beyond the maximum lift.
    const reach = heightLimit(innerWidth, innerHeight) + base;
    tiles(flights, time, camera.zoom, base);
    const tagged = compact.matches;
    const tags: LabelItem[] = [];
    const lines: TagText[] = [];
    let selectedTag = -1;
    for (let i = 0; i < flights.length; i++) {
      const flight = flights[i];
      const position = positions[i];
      const { lon, lat, heading } = position;
      // Live aircraft fade in when they appear and out when their data is stale.
      const opacity = position.opacity ?? 1;
      if (opacity <= 0) continue;
      const ground = project([lon, lat]);
      if (
        ground.x < -reach ||
        ground.y < -reach ||
        ground.x > innerWidth + reach ||
        ground.y > innerHeight + reach
      )
        continue;
      const { x, y } =
        !depth || camera.pitch === 0
          ? ground
          : sky(
              position,
              ground,
              // A replayed aircraft has no `surface`, only the flag.
              position.surface ?? (flight.telemetry?.(time).onGround ? 1 : 0),
            );
      const size = flight === selected ? base * 1.25 : base;
      const margin = size * 0.6;
      if (
        x < -margin ||
        y < -margin ||
        x > innerWidth + margin ||
        y > innerHeight + margin
      )
        continue;
      // The selected jet always shows.
      if (flight !== selected && !thin.keep(i, flight)) continue;
      jets.add(x, y, heading, opacity, flight === selected, !!flight.emergency);
      hits.push({ x, y, radius: Math.max(20, size / 2), value: flight });
      if (flight === selected && Math.hypot(x - ground.x, y - ground.y) > 4) {
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.globalAlpha = 0.75;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(ground.x, ground.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.ellipse(ground.x, ground.y, 7, 3, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (flight === selected) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, size * 0.57, 0, Math.PI * 2);
        ctx.stroke();
      }
      const urgent = !!flight.emergency;
      if (urgent) drawEmergencyRing(ctx, x, y, size * 0.57 + 4);
      const labelled = camera.zoom >= 8 || flight === selected || urgent;
      const callsign = markedCallsign(flight);
      if (tagged) {
        if (flight === selected) selectedTag = tags.length;
        if (labelled) {
          const altitude = feetTag(position);
          lines.push({ callsign, altitude, urgent });
          tags.push({
            id: flight.icao24,
            x,
            y,
            // The tag also clears the ring of a selected or marked aircraft.
            half: urgent
              ? size * 0.57 + 6
              : size * (flight === selected ? 0.6 : 0.5),
            width: Math.max(
              callsign.length * TAG_CHAR,
              altitude.length * TAG_SMALL_CHAR,
            ),
            height: TAG_HEIGHT,
          });
        }
        continue;
      }
      const gap = size * 0.6 + (urgent ? 8 : 4);
      if (!labelled) continue;
      const text = mapLabel(callsign, position);
      const tx =
        x + ctx.measureText(text).width + gap > innerWidth
          ? x - ctx.measureText(text).width - gap
          : x + gap;
      ctx.lineWidth = 5;
      ctx.strokeStyle = "#081424";
      ctx.strokeText(text, tx, y + 4);
      ctx.fillStyle = urgent
        ? EMERGENCY_COLOR
        : flight === selected
          ? accent
          : "#fff";
      ctx.fillText(text, tx, y + 4);
    }
    if (tagged) drawTags(ctx, tags, lines, selectedTag, accent);
    jets.render();
    ctx.restore();
  }
  /** One stroke along runs of points. */
  function strokeRuns(
    ctx: CanvasRenderingContext2D,
    runs: readonly (readonly PathPoint[])[],
  ) {
    ctx.beginPath();
    for (const run of runs)
      run.forEach((p, i) => {
        const { x, y } = sky(p);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
    ctx.stroke();
  }
  /**
   * The selected live flight's route line: the flown leg, a dim line behind
   * the aircraft, the dashed line ahead, and both airports with their codes.
   */
  function drawRouteLine(
    ctx: CanvasRenderingContext2D,
    line: MapRouteLine,
    accent: string,
    halfWorld: number,
  ) {
    drawTrace(ctx, line.flown, halfWorld);
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.5;
    strokeRuns(ctx, line.behind);
    ctx.globalAlpha = 1;
    ctx.setLineDash([6, 5]);
    strokeRuns(ctx, line.ahead);
    ctx.setLineDash([]);
    ctx.font = 'bold 12px "IBM Plex Mono",monospace';
    ctx.textAlign = "center";
    for (const { code, point } of line.airports) {
      const { x, y } = project(point);
      if (x < -40 || y < -40 || x > innerWidth + 40 || y > innerHeight + 40)
        continue;
      ctx.lineWidth = 1.5;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 8, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "#061320ed";
      ctx.beginPath();
      ctx.roundRect(x - 22, y + 12, 44, 24, 6);
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.fillText(code, x, y + 28);
    }
    ctx.restore();
  }
  /**
   * The selected aircraft's comet tail (F-20), fading toward its oldest
   * point: one stroke per few segments, at their mean opacity. A step longer
   * than half the world is a wrap: skipped.
   */
  function drawTail(
    ctx: CanvasRenderingContext2D,
    runs: readonly (readonly TailVertex[])[],
    accent: string,
    halfWorld: number,
  ) {
    if (!runs.length) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    for (const run of runs) {
      let prev = sky(run[0]);
      for (let k = 1; k < run.length; k += TAIL_STROKE) {
        const end = Math.min(run.length - 1, k + TAIL_STROKE - 1);
        ctx.globalAlpha =
          ((run[k - 1].fade + run[end].fade) / 2) * TAIL_OPACITY;
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        for (let i = k; i <= end; i++) {
          const next = sky(run[i]);
          if (Math.abs(next.x - prev.x) > halfWorld) ctx.moveTo(next.x, next.y);
          else ctx.lineTo(next.x, next.y);
          prev = next;
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  /** Flight mode: the dashed join from the trace's end to the live aircraft. */
  function drawJoin(
    ctx: CanvasRenderingContext2D,
    runs: readonly (readonly PathPoint[])[],
  ) {
    if (!runs.length) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.setLineDash([6, 6]);
    for (const [width, color] of [
      [5, "#081424"],
      [2, "#ffffff"],
    ] as const) {
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (const run of runs)
        run.forEach((p, i) => {
          const { x, y } = sky(p);
          if (i) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        });
      ctx.stroke();
    }
    ctx.restore();
  }
  // Colours of each trace run, made once per run.
  const runColors = new WeakMap<readonly PathPoint[], string[]>();
  /**
   * The trace legs (already split at the antimeridian), coloured by altitude
   * over a dark casing. A step longer than half the world is a wrap: skipped.
   */
  function drawTrace(
    ctx: CanvasRenderingContext2D,
    runs: readonly (readonly PathPoint[])[],
    halfWorld: number,
  ) {
    if (!runs.length) return;
    ctx.save();
    ctx.lineCap = ctx.lineJoin = "round";
    const projected = runs.map((run) => {
      let colors = runColors.get(run);
      if (!colors) {
        colors = run.map((p) => cssColor(altitudeColor(p)));
        runColors.set(run, colors);
      }
      return { xy: run.map((p) => sky(p)), colors };
    });
    const joined = (a: { x: number }, b: { x: number }) =>
      Math.abs(b.x - a.x) <= halfWorld;
    // The casing: one path per run.
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#081424";
    ctx.beginPath();
    for (const { xy } of projected)
      xy.forEach((p, i) =>
        i && joined(xy[i - 1], p) ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y),
      );
    ctx.stroke();
    // The colour: one stroke per run of equal colour.
    ctx.lineWidth = 3;
    for (const { xy, colors } of projected) {
      for (let i = 1; i < xy.length;) {
        const color = colors[i - 1];
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(xy[i - 1].x, xy[i - 1].y);
        for (; i < xy.length && colors[i - 1] === color; i++)
          if (joined(xy[i - 1], xy[i])) ctx.lineTo(xy[i].x, xy[i].y);
          else ctx.moveTo(xy[i].x, xy[i].y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  return {
    get loaded() {
      return loaded;
    },
    prepare,
    draw,
    drawChase,
    hit,
    dispose: () => map.remove(),
  };
}

/** Corner c (0 to 3, around the tile) of the tile at (west, south). */
function corner(west: number, south: number, degrees: number, c: number) {
  return [
    west + (c === 1 || c === 2 ? degrees : 0),
    south + (c >= 2 ? degrees : 0),
  ] as Point;
}
