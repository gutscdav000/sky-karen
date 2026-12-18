// The three.js lines of a trace path: one line per leg, coloured by altitude.
import { Color, Group, SRGBColorSpace } from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { airPoint } from "../camera/orbit.ts";
import { altitudeColor, type PathPoint } from "./path.ts";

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
