// The three.js lines of a trace path: one line per leg, coloured by altitude.
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  Line,
  LineDashedMaterial,
  SRGBColorSpace,
} from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { airPoint } from "../camera/orbit.ts";
import { altitudeColor, joinPoints, type PathPoint } from "./path.ts";
import type { AirPoint } from "../../domain/flight.ts";

/** Line width, CSS pixels. */
const WIDTH = 3;

/**
 * Lines for each leg, its points raised like the aircraft (`heightScale`, see
 * airPoint). Points on the surface sit slightly above it, so the globe's
 * facets do not hide them; `lift` is that height in globe radii.
 */
export function traceLines(
  paths: readonly (readonly PathPoint[])[],
  heightScale: number,
  lift: number,
) {
  const group = new Group();
  group.name = "trace";
  const material = new LineMaterial({
    linewidth: WIDTH,
    vertexColors: true,
    // Keep the line above the globe it hugs; the far side stays hidden.
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });
  const geometries: LineGeometry[] = [];
  const color = new Color();
  let freed = false;
  for (const points of paths) {
    const positions: number[] = [],
      colors: number[] = [];
    for (const p of points) {
      const v = airPoint(p, heightScale).multiplyScalar(1 + lift);
      positions.push(v.x, v.y, v.z);
      // The ramp is sRGB, like the 2D map; the shader works in linear light.
      color.setRGB(...altitudeColor(p), SRGBColorSpace);
      colors.push(color.r, color.g, color.b);
    }
    const geometry = new LineGeometry();
    geometry.setPositions(positions);
    geometry.setColors(colors);
    geometries.push(geometry);
    group.add(new Line2(geometry, material));
  }
  return {
    group,
    /** Free every geometry and the material. Safe to call twice. */
    dispose() {
      if (freed) return;
      freed = true;
      group.removeFromParent();
      group.clear();
      for (const g of geometries) g.dispose();
      geometries.length = 0;
      material.dispose();
    },
  };
}

/** Points along the join line; one more than its segments. */
const JOIN_POINTS = 49;

/** The dashed line from the last trace position to the live position. */
export function joinLine() {
  return arcLine({ name: "trace-join", color: 0xffffff, opacity: 0.85 });
}

/**
 * A thin great-circle line whose ends move every frame, so it reuses one
 * buffer: `update` rewrites it. Dashed (about 24 dashes whatever the length)
 * unless `dashed` is false.
 */
export function arcLine(options: {
  name: string;
  color: number;
  opacity: number;
  dashed?: boolean;
}) {
  const dashed = options.dashed ?? true;
  const positions = new Float32Array(JOIN_POINTS * 3);
  const distances = new Float32Array(JOIN_POINTS);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("lineDistance", new BufferAttribute(distances, 1));
  const material = new LineDashedMaterial({
    color: options.color,
    transparent: true,
    opacity: options.opacity,
    dashSize: 1,
    gapSize: dashed ? 1 : 0,
  });
  const line = new Line(geometry, material);
  line.name = options.name;
  line.frustumCulled = false;
  line.visible = false;
  return {
    line,
    material,
    /** Draw the line from a to b, raised like the trace; hide it without ends. */
    update(
      ends: { from: AirPoint; to: AirPoint } | undefined,
      heightScale: number,
      lift: number,
    ) {
      line.visible = !!ends;
      if (!ends) return;
      const points = joinPoints(ends.from, ends.to, JOIN_POINTS - 1);
      let total = 0;
      for (let i = 0; i < points.length; i++) {
        const v = airPoint(points[i], heightScale).multiplyScalar(1 + lift);
        if (i) {
          const j = (i - 1) * 3;
          total += Math.hypot(
            v.x - positions[j],
            v.y - positions[j + 1],
            v.z - positions[j + 2],
          );
        }
        positions.set([v.x, v.y, v.z], i * 3);
        distances[i] = total;
      }
      material.dashSize = Math.max(total, 1e-9) / 48;
      material.gapSize = dashed ? material.dashSize : 0;
      geometry.attributes.position.needsUpdate = true;
      geometry.attributes.lineDistance.needsUpdate = true;
    },
    dispose() {
      line.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
}
