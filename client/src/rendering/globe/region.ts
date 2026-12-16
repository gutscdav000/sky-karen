import { geoEquirectangular, geoPath } from "d3-geo";
import { feature, mesh } from "topojson-client";
import lakes from "./lakes.json";
import world from "world-atlas/countries-50m.json";
import type { Topology, GeometryCollection } from "topojson-specification";
import * as T from "three";
import { earthPoint } from "../camera/orbit.ts";
import type { Style } from "../themes/styles.ts";

// Use the same outlines for the fill and the independent, screen-thin 3D edges.
const topology = world as unknown as Topology;
const countries = world.objects.countries as unknown as GeometryCollection;
const colors = {
  "blue-hour": ["#081a33", "#1b3a5a", "#75b5dd"],
  orbit: ["#091322", "#292c34", "#e4c993"],
  altitude: ["#101e2c", "#343337", "#cbb597"],
};
export function regionLayer(geometry: T.SphereGeometry) {
  const canvas = document.createElement("canvas");
  canvas.width = 4096;
  canvas.height = 2048;
  const ctx = canvas.getContext("2d")!;
  const projection = geoEquirectangular()
    .translate([2048, 1024])
    .scale(4096 / (2 * Math.PI));
  ctx.beginPath();
  geoPath(
    projection,
    ctx,
  )(feature(topology, world.objects.land as unknown as GeometryCollection));
  ctx.fill();
  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  geoPath(
    projection,
    ctx,
  )({ type: "MultiPolygon", coordinates: lakes.rings.map((ring) => [ring]) });
  ctx.fill();
  const mask = new T.CanvasTexture(canvas);
  mask.generateMipmaps = false;
  mask.minFilter = T.LinearFilter;
  const uniforms = {
    land: { value: new T.Color() },
    water: { value: new T.Color() },
    mask: { value: mask },
    blend: { value: 0 },
  };
  const fill = new T.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: `varying vec2 coord;
 void main(){coord=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
    fragmentShader: `uniform sampler2D mask;
 uniform vec3 land,water;
 uniform float blend;
 varying vec2 coord;
 void main(){
   float coverage=texture2D(mask,coord).a;
   vec2 grid=coord*vec2(36.,18.);
   vec2 distanceToLine=abs(fract(grid+0.5)-0.5)/max(fwidth(grid),vec2(0.00001));
   float line=1.-smoothstep(0.,1.,min(distanceToLine.x,distanceToLine.y));
   vec3 color=mix(water,land,coverage);
   gl_FragColor=vec4(color+vec3(0.012)*line,blend);
   #include <colorspace_fragment>
 }`,
  });
  const surface = new T.Mesh(geometry, fill);
  surface.renderOrder = -2;
  const vertices: number[] = [];
  for (const line of mesh(topology, countries).coordinates.concat(
    lakes.rings,
  )) {
    let last: T.Vector3 | undefined;
    for (const [lon, lat] of line) {
      const point = earthPoint([lon, lat]).multiplyScalar(1.0004);
      if (last)
        vertices.push(last.x, last.y, last.z, point.x, point.y, point.z);
      last = point;
    }
  }
  const edges = new T.BufferGeometry();
  edges.setAttribute("position", new T.Float32BufferAttribute(vertices, 3));
  const ink = new T.LineBasicMaterial({ transparent: true, depthWrite: false });
  const outlines = new T.LineSegments(edges, ink);
  outlines.renderOrder = -1;
  surface.add(outlines);
  return {
    surface,
    update(style: Style, blend: number) {
      surface.visible = blend > 0;
      const [water, land, line] = colors[style];
      uniforms.land.value.set(land);
      uniforms.water.value.set(water);
      uniforms.blend.value = blend;
      ink.color.set(line);
      ink.opacity = blend * 0.8;
    },
    dispose: () => mask.dispose(),
  };
}
