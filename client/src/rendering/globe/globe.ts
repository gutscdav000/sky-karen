import { geoEquirectangular } from "d3-geo";
import {
  CanvasTexture,
  MeshBasicMaterial,
  SRGBColorSpace,
  Vector3,
  type PerspectiveCamera,
} from "three";
import { drawGeography, pixels } from "./map.ts";
import type { Airport, Flight, Route } from "../../data.ts";
import { earthPoint, positionPoint } from "../camera/orbit.ts";
import { levelTag } from "../aircraft/labels.ts";
import {
  drawEmergencyRing,
  markedCallsign,
} from "../aircraft/emergency-mark.ts";
import { EMERGENCY_COLOR } from "../../domain/emergency.ts";

import type { Style } from "../themes/styles.ts";
const surfaces = new Map<Style, MeshBasicMaterial>();
// Bake the same borders and lighting as the two canvas views onto a sphere.
export function globeMaterial(style: "blue-hour" | "altitude") {
  const existing = surfaces.get(style);
  if (existing) return existing;
  const source = pixels(style);
  if (!source) return;
  const canvas = document.createElement("canvas");
  const w = (canvas.width = source.width),
    h = (canvas.height = source.height);
  const c = canvas.getContext("2d")!;
  const image = c.createImageData(w, h),
    src = source.data,
    dst = image.data;
  for (let i = 0; i < src.length; i += 4) {
    if (style === "blue-hour") {
      dst[i] = 5 + src[i] * 0.92;
      dst[i + 1] = 14 + src[i + 1] * 0.89;
      dst[i + 2] = 31 + src[i + 2] * 0.96;
    } else {
      const shade = src[i] * 0.47 + (src[i] - (src[i - 4] || 0)) * 1.25;
      dst[i] = 19 + shade;
      dst[i + 1] = 41 + shade;
      dst[i + 2] = 57 + shade;
    }
    dst[i + 3] = 255;
  }
  c.putImageData(image, 0, 0);
  drawGeography(
    c,
    geoEquirectangular()
      .translate([w / 2, h / 2])
      .scale(w / (2 * Math.PI)),
    style,
  );
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  const material = new MeshBasicMaterial({ map });
  surfaces.set(style, material);
  return material;
}

export function disposeSurfaces() {
  for (const mat of surfaces.values()) {
    mat.map?.dispose();
    mat.dispose();
  }
  surfaces.clear();
}
function project(v: Vector3, camera: PerspectiveCamera) {
  const delta = v.clone().sub(camera.position);
  const nearest = camera.position
    .clone()
    .addScaledVector(
      delta,
      Math.min(1, -camera.position.dot(delta) / delta.lengthSq()),
    );
  if (nearest.lengthSq() < 0.999999) return;
  const pt = v.clone().project(camera);
  if (Math.abs(pt.x) > 1 || Math.abs(pt.y) > 1 || Math.abs(pt.z) > 1) return;
  return {
    x: ((1 + pt.x) * innerWidth) / 2,
    y: ((1 - pt.y) * innerHeight) / 2,
  };
}
// The airports on any route, recomputed when the flight list changes.
let airportsOf: readonly Flight[] | undefined;
let airports: { port: Airport; point: Vector3 }[] = [];
function knownAirports(flights: readonly Flight[]) {
  if (flights !== airportsOf) {
    airportsOf = flights;
    const ports = new Map<string, Airport>();
    for (const f of flights)
      if (f.route)
        for (const port of [f.route.from, f.route.to])
          if (!ports.has(port.code)) ports.set(port.code, port);
    airports = [...ports.values()].map((port) => ({
      port,
      point: earthPoint(port.point),
    }));
  }
  return airports;
}
export function annotate(
  ctx: CanvasRenderingContext2D,
  camera: PerspectiveCamera,
  style: Style,
  f: Flight | undefined,
  flights: readonly Flight[],
  t: number,
  regionBlend: number,
  heightScale: number,
  /** The route of a flight without one of its own (live data). */
  extraRoute?: Route,
) {
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  const amber = style === "altitude";
  const accent = amber ? "#ffc16a" : "#56e4ff";
  if (style === "blue-hour" && f) {
    const plane = project(positionPoint(f.position(t), heightScale), camera);
    if (plane) {
      ctx.save();
      ctx.strokeStyle = "#56e4ff88";
      ctx.fillStyle = "#56e4ff22";
      ctx.shadowColor = accent;
      ctx.shadowBlur = 14;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(plane.x, plane.y, 24, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.font = 'bold 12px "IBM Plex Mono"';
  ctx.textAlign = "center";
  const labels: { x: number; y: number }[] = [];
  const route = f?.route ?? extraRoute;
  for (const { code, point } of route ? [route.from, route.to] : []) {
    const xy = project(earthPoint(point), camera);
    if (!xy) continue;
    const { x, y } = xy;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    for (const r of [4, 8]) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      if (r === 4) ctx.fill();
      else ctx.stroke();
    }
    ctx.fillStyle = "#061320ed";
    ctx.beginPath();
    ctx.roundRect(x - 22, y + 12, 44, 24, 6);
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.fillText(code, x, y + 28);
    labels.push({ x, y: y + 24 });
  }
  if (regionBlend > 0) {
    ctx.save();
    ctx.globalAlpha = regionBlend;
    ctx.font = '600 12px "Manrope Variable",sans-serif';
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#071423";
    ctx.fillStyle = "#cbdeee";
    for (const { port, point } of knownAirports(flights)) {
      if (port.code === route?.from.code || port.code === route?.to.code)
        continue;
      const xy = project(point, camera);
      if (!xy) continue;
      const { x, y } = xy;
      if (labels.some((l) => Math.abs(x - l.x) < 94 && Math.abs(y - l.y) < 36))
        continue;
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.fill();
      ctx.strokeText(port.city, x, y + 16);
      ctx.fillText(port.city, x, y + 16);
      labels.push({ x, y: y + 12 });
    }
    ctx.restore();
  }
  drawEmergencies(ctx, camera, f, flights, t, labels, heightScale);
  if (!amber) return;
  ctx.font = '11px "IBM Plex Mono"';
  const ordered = f ? [f, ...flights.filter((other) => other !== f)] : flights;
  for (const flight of ordered) {
    const position = flight.position(t);
    if (position.opacity === 0) continue;
    const point = positionPoint(position, heightScale);
    const plane = project(point, camera);
    if (!plane) continue;
    const base = project(point.normalize(), camera);
    if (base) {
      ctx.beginPath();
      ctx.moveTo(base.x, base.y);
      ctx.lineTo(plane.x, plane.y);
      ctx.strokeStyle = "#ffc16aaa";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(base.x, base.y, 2, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
    }
    const level = levelTag(position);
    const x = plane.x + 33,
      y = plane.y - 11;
    if (!level || x + 22 > innerWidth || y < 12) continue;
    if (labels.some((a) => Math.abs(a.x - x) < 56 && Math.abs(a.y - y) < 22))
      continue;
    labels.push({ x, y });
    ctx.fillStyle = "#061320df";
    ctx.beginPath();
    ctx.roundRect(x - 21, y - 10, 42, 18, 4);
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.fillText(level, x, y + 3);
  }
}

/**
 * A ring and the code at every aircraft with an emergency squawk, the selected
 * one first. A label that would cover another one is left out, never a ring.
 */
function drawEmergencies(
  ctx: CanvasRenderingContext2D,
  camera: PerspectiveCamera,
  selected: Flight | undefined,
  flights: readonly Flight[],
  t: number,
  labels: { x: number; y: number }[],
  heightScale: number,
) {
  ctx.save();
  ctx.font = 'bold 12px "IBM Plex Mono",monospace';
  ctx.textAlign = "center";
  ctx.lineJoin = "round";
  const draw = (flight: Flight) => {
    const position = flight.position(t);
    if (position.opacity === 0) return;
    const at = project(positionPoint(position, heightScale), camera);
    if (!at) return;
    const { x } = at;
    const radius = flight === selected ? 24 : 16;
    drawEmergencyRing(ctx, x, at.y, radius);
    const y = at.y + radius + 14;
    if (labels.some((l) => Math.abs(x - l.x) < 90 && Math.abs(y - l.y) < 16))
      return;
    labels.push({ x, y });
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#071423";
    ctx.strokeText(markedCallsign(flight), x, y);
    ctx.fillStyle = EMERGENCY_COLOR;
    ctx.fillText(markedCallsign(flight), x, y);
  };
  if (selected?.emergency) draw(selected);
  for (const flight of flights)
    if (flight.emergency && flight !== selected) draw(flight);
  ctx.restore();
}

export function starfield() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 640;
  const c = canvas.getContext("2d")!;
  let seed = 31;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 680; i++) {
    c.fillStyle = "rgba(170,209,255," + random() * 0.66 + ")";
    c.beginPath();
    c.arc(random() * 640, random() * 640, random() * 0.95, 0, 2 * Math.PI);
    c.fill();
  }
  return "url(" + canvas.toDataURL() + ")";
}
