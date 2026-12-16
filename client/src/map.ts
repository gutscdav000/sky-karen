import { geoPath, geoGraticule10, type GeoProjection } from "d3-geo";
import { feature } from "topojson-client";
import world from "world-atlas/countries-110m.json";
import type { Topology, GeometryCollection } from "topojson-specification";
const countries = feature(
  world as unknown as Topology,
  world.objects.countries as unknown as GeometryCollection,
);
type MapView = "blue-hour" | "altitude";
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
  };
  img.src = "/" + name;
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
