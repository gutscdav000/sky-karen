import {
  geoOrthographic,
  geoMercator,
  geoDistance,
  geoPath,
  geoGraticule10,
  type GeoProjection,
} from "d3-geo";
import { feature } from "topojson-client";
import world from "world-atlas/countries-110m.json";
import type { Topology, GeometryCollection } from "topojson-specification";
import {
  flights,
  coord,
  progress,
  altitude,
  type Point,
  type Flight,
} from "./data.ts";

const countries = feature(
  world as unknown as Topology,
  world.objects.countries as unknown as GeometryCollection,
);
const base = document
  .querySelector<HTMLCanvasElement>("#base")!
  .getContext("2d")!;
const ctx = document
  .querySelector<HTMLCanvasElement>("#traffic")!
  .getContext("2d")!;
const rad = Math.PI / 180;
const clamp = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, v));
type MapView = "blue-hour" | "altitude";
let mode: MapView = "blue-hour";
let w = 0,
  h = 0,
  cx = 0,
  cy = 0,
  scale = 0,
  zoom = 1,
  lon = 0,
  lat = 0,
  dpr = 1;
let project: GeoProjection,
  dirty = true,
  dragging = false;
let hits: { x: number; y: number; f: Flight }[] = [];
const textures: ImageData[] = [];
export function pixels(view: MapView) {
  return textures[view === "blue-hour" ? 0 : 1];
}
for (const [i, name] of ["night.jpg", "terrain.png"].entries()) {
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const c = canvas.getContext("2d")!;
    c.drawImage(img, 0, 0);
    textures[i] = c.getImageData(0, 0, img.width, img.height);
    dirty = true;
  };
  img.src = "/" + name;
}
export function resize() {
  w = innerWidth;
  h = innerHeight;
  dpr = Math.min(devicePixelRatio, 2);
  for (const c of [base, ctx]) {
    c.canvas.width = w * dpr;
    c.canvas.height = h * dpr;
    c.scale(dpr, dpr);
  }
  dirty = true;
}
export function resetMap(view: MapView) {
  mode = view;
  zoom = 1;
  [lon, lat] = view === "blue-hour" ? [-32, 35] : [5, 47];
  dirty = true;
}
export function focus(f: Flight, t: number) {
  const p = progress(f, t);
  [lon, lat] = f.path(p);
  dirty = true;
}
export function magnify(delta: number) {
  zoom = clamp(zoom * delta, 0.55, 12);
  dirty = true;
}
export function pan(x: number, y: number) {
  lon -= x / scale / rad;
  lat = clamp(lat + y / scale / rad / (mode === "altitude" ? 0.6 : 1), -82, 82);
  dirty = true;
}
export function drag(value: boolean) {
  dragging = value;
  dirty = true;
}
export function hit(x: number, y: number) {
  return hits
    .slice()
    .reverse()
    .find((a) => Math.hypot(x - a.x, y - a.y) < 17)?.f;
}

// Inverse orthographic sampling keeps the night lights aligned with the vector coastline.
function raster(globe: boolean) {
  const tex = textures[globe ? 0 : 1];
  if (!tex) return;
  const factor = dragging ? 0.45 : Math.min(dpr, 1.5);
  const left = globe ? Math.max(0, cx - scale) : 0,
    top = globe ? Math.max(0, cy - scale) : 0;
  const width = globe ? Math.min(w, cx + scale) - left : w,
    height = globe ? Math.min(h, cy + scale) - top : h;
  const buffer = document.createElement("canvas");
  buffer.width = Math.ceil(width * factor);
  buffer.height = Math.ceil(height * factor);
  const c = buffer.getContext("2d")!,
    out = c.createImageData(buffer.width, buffer.height);
  const sin = Math.sin(lat * rad),
    cos = Math.cos(lat * rad);
  for (let j = 0, k = 0; j < buffer.height; j++) {
    const y = (cy - top - j / factor) / scale;
    for (let i = 0; i < buffer.width; i++, k += 4) {
      const x = (left + i / factor - cx) / scale;
      if (globe && x * x + y * y > 1) continue;
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      const a = globe
        ? lon * rad + Math.atan2(x, z * cos - y * sin)
        : lon * rad + x;
      const b = globe
        ? Math.asin(y * cos + z * sin)
        : 2 * Math.atan(Math.exp(y / 0.6 + Math.asinh(Math.tan(lat * rad)))) -
          Math.PI / 2;
      const u = Math.floor(
        ((((a / (2 * Math.PI) + 0.5) % 1) + 1) % 1) * tex.width,
      );
      const v = clamp(
        Math.floor((0.5 - b / Math.PI) * tex.height),
        0,
        tex.height - 1,
      );
      const n = 4 * (v * tex.width + u),
        data = tex.data;
      if (globe) {
        const rim = (1 - z) ** 4 * (0.8 + 0.35 * y);
        const light = data[n],
          sea = data[n + 2];
        out.data[k] = 5 + light * 0.92 + rim * 60;
        out.data[k + 1] = 14 + data[n + 1] * 0.89 + rim * 150;
        out.data[k + 2] = 31 + sea * 0.96 + rim * 230;
      } else {
        const relief = data[n],
          shade = relief * 0.47 + (relief - (data[n - 4] || 0)) * 1.25;
        out.data[k] = 19 + shade;
        out.data[k + 1] = 41 + shade;
        out.data[k + 2] = 57 + shade;
      }
      out.data[k + 3] = 255;
    }
  }
  c.putImageData(out, 0, 0);
  base.drawImage(buffer, left, top, width, height);
}
function circle(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  fill = false,
) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  if (fill) {
    c.fillStyle = color;
    c.fill();
  } else {
    c.strokeStyle = color;
    c.stroke();
  }
}
function background() {
  dirty = false;
  cx = w < 760 ? w / 2 : w * 0.59;
  cy = h * (w < 760 ? 0.41 : 0.49);
  const radius = Math.min(
    w * (w < 760 ? 0.46 : 0.397),
    h * (w < 760 ? 0.41 : 0.389),
  );
  scale = zoom * (mode === "blue-hour" ? radius : Math.max(w, h * 1.6));
  base.fillStyle = mode === "blue-hour" ? "#030914" : "#132939";
  base.fillRect(0, 0, w, h);
  if (mode === "blue-hour") {
    project = geoOrthographic()
      .rotate([-lon, -lat])
      .translate([cx, cy])
      .scale(scale);
    let seed = 31;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < (w * h) / 620; i++)
      circle(
        base,
        random() * w,
        random() * h,
        random() * 0.85,
        "rgba(170,209,255," + random() * 0.66 + ")",
        true,
      );
    const halo = base.createRadialGradient(
      cx,
      cy,
      scale * 0.97,
      cx,
      cy,
      scale * 1.26,
    );
    halo.addColorStop(0, "#429fffaa");
    halo.addColorStop(0.18, "#1969d443");
    halo.addColorStop(1, "#0e4fc000");
    base.fillStyle = halo;
    base.fillRect(0, 0, w, h);
    circle(base, cx, cy, scale, "#0a2241", true);
    raster(true);
    circle(base, cx, cy, scale, "#90d7ffbc");
  } else {
    project = geoMercator()
      .rotate([-lon, 0])
      .center([0, lat])
      .translate([cx, cy])
      .scale(scale);
  }
  if (mode === "altitude") {
    raster(false);
    base.translate(0, cy * 0.4);
    base.scale(1, 0.6);
  }
  drawGeography(base, project, mode);
  if (mode === "altitude") base.setTransform(dpr, 0, 0, dpr, 0, 0);
}
export function drawGeography(
  base: CanvasRenderingContext2D,
  project: GeoProjection,
  mode: MapView,
) {
  const path = geoPath(project, base);
  base.beginPath();
  path(countries);
  base.fillStyle = mode === "blue-hour" ? "#4271ae16" : "#dae8e60c";
  base.fill();
  base.strokeStyle = mode === "blue-hour" ? "#82bafa4a" : "#cceaff55";
  base.lineWidth = 0.75;
  base.stroke();
  base.beginPath();
  path(geoGraticule10());
  base.strokeStyle = mode === "blue-hour" ? "#94caff22" : "#a2dce529";
  base.stroke();
}
function screen(pt: Point): Point | null {
  if (mode === "blue-hour" && geoDistance([lon, lat], pt) > Math.PI / 2)
    return null;
  const xy = project(pt)!;
  if (mode === "altitude") xy[1] = cy + (xy[1] - cy) * 0.6;
  return xy;
}
function curve(
  f: Flight,
  a: number,
  b: number,
  color: string,
  width: number,
  dash = false,
) {
  ctx.beginPath();
  let last: Point | null = null;
  const count = Math.max(3, Math.ceil((b - a) * 80));
  for (let i = 0; i <= count; i++) {
    const xy = screen(f.path(a + ((b - a) * i) / count));
    if (xy) {
      if (!last || Math.abs(last[0] - xy[0]) > scale * 3) ctx.moveTo(...xy);
      else ctx.lineTo(...xy);
    }
    last = xy;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash ? [5, 6] : []);
  ctx.stroke();
  ctx.setLineDash([]);
}
const airplane = new Path2D(
  "M0 -12 Q2 -12 2 -7 L2 -3 10 2 10 4 2 2 1.5 8 4 10 4 11 0 10 -4 11 -4 10 -1.5 8 -2 2 -10 4 -10 2 -2 -3 -2 -7 Q-2 -12 0 -12",
);
export function draw(t: number, selected?: Flight) {
  if (dirty) background();
  ctx.clearRect(0, 0, w, h);
  hits = [];
  const color = mode === "blue-hour" ? "#56e4ff" : "#ffc16a";
  for (const f of flights) {
    if (f === selected) continue;
    const p = progress(f, t);
    curve(f, Math.max(0, p - 0.063), p, "#b5ecff55", 1.2);
  }
  if (selected) {
    const p = progress(selected, t);
    ctx.shadowColor = color;
    ctx.shadowBlur = 7;
    curve(selected, 0, p, color, 2.4);
    ctx.shadowBlur = 0;
    curve(selected, p, 1, color, 1.8, true);
  }
  for (const f of [
    ...flights.filter((f) => f !== selected),
    ...(selected ? [selected] : []),
  ]) {
    const active = selected === f,
      p = progress(f, t),
      xy = screen(f.path(p)),
      next = screen(f.path(p + 0.0001));
    if (!xy || !next) continue;
    let [x, y] = xy;
    if (x < 0 || x > w || y < 0 || y > h + 120) continue;
    const angle = Math.atan2(next[1] - y, next[0] - x) + Math.PI / 2;
    if (mode === "altitude") {
      circle(ctx, x, y, 3, color, true);
      ctx.beginPath();
      ctx.moveTo(x, y);
      y -= altitude(f, p) / 380;
      ctx.lineTo(x, y);
      ctx.strokeStyle = color + "aa";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.font = '10px "IBM Plex Mono"';
      ctx.fillStyle = color;
      ctx.fillText("FL" + altitude(f, p) / 100, x + 12, y + 3);
    }
    if (!active && hits.some((a) => Math.hypot(x - a.x, y - a.y) < 23))
      continue;
    if (!active && selected) {
      const target = screen(selected.path(progress(selected, t)));
      if (target && Math.hypot(x - target[0], y - target[1]) < 34) continue;
    }
    hits.push({ x, y, f });
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    if (active) {
      ctx.lineWidth = 1;
      circle(ctx, 0, 0, 23, color + "28", true);
      circle(ctx, 0, 0, 23, color + "99");
      ctx.scale(1.43, 1.43);
    } else ctx.scale(0.79, 0.79);
    ctx.fillStyle = active
      ? color
      : mode === "blue-hour"
        ? "#f2f9ff"
        : "#ecfaff";
    ctx.shadowColor = active ? color : "#00132a";
    ctx.shadowBlur = active ? 12 : 5;
    ctx.fill(airplane);
    ctx.restore();
  }
  if (selected)
    for (const code of [selected.from, selected.to]) {
      const xy = screen(coord(code));
      if (!xy) continue;
      const [x, y] = xy;
      ctx.lineWidth = 1.5;
      circle(ctx, x, y, 8, color);
      circle(ctx, x, y, 4, color, true);
      ctx.fillStyle = "#061320ef";
      ctx.beginPath();
      ctx.roundRect(x - 23, y + 14, 46, 25, 6);
      ctx.fill();
      ctx.font = 'bold 13px "IBM Plex Mono"';
      ctx.textAlign = "center";
      ctx.fillStyle = color;
      ctx.fillText(code, x, y + 31);
      ctx.textAlign = "left";
    }
}
