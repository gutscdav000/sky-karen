import { localHeightFraction } from "../height.ts";
import type { Map as VectorMap } from "maplibre-gl";

export const terrainURL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

export function heightLimit(width: number, height: number) {
  return Math.min(width, height) * localHeightFraction;
}

/** Project the vertical segment above a ground anchor through the map camera.
 * Limit its length smoothly before a high flight crosses the camera plane.
 * The ground anchor and telemetry never change. */
export function aboveGround(
  ground: { x: number; y: number },
  height: number,
  clipW: number,
  matrix: ArrayLike<number>,
  width: number,
  screenHeight: number,
) {
  if (height <= 0 || clipW <= 0) return ground;
  const x = (matrix[8] * width) / 2 - (ground.x - width / 2) * matrix[11];
  const y =
    (-matrix[9] * screenHeight) / 2 -
    (ground.y - screenHeight / 2) * matrix[11];
  const limit = heightLimit(width, screenHeight);
  const factor =
    height /
    (clipW +
      Math.max(0, matrix[11]) * height +
      (height * Math.hypot(x, y)) / limit);
  return { x: ground.x + x * factor, y: ground.y + y * factor };
}

export function installDepth(map: VectorMap, container: HTMLElement) {
  const building = map.getStyle().layers.find((l) => l.id === "building");
  if (building && building.type === "fill") {
    const before = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
    map.addLayer(
      {
        id: "sky-buildings",
        type: "fill-extrusion",
        source: building.source,
        ...(building["source-layer"]
          ? { "source-layer": building["source-layer"] }
          : {}),
        minzoom: 13,
        filter: ["!=", ["get", "hide_3d"], true],
        paint: {
          "fill-extrusion-color": "#34546c",
          "fill-extrusion-height": [
            "max",
            0,
            ["to-number", ["get", "render_height"], 0],
          ],
          "fill-extrusion-base": [
            "max",
            0,
            ["to-number", ["get", "render_min_height"], 0],
          ],
          "fill-extrusion-opacity": [
            "interpolate",
            ["linear"],
            ["zoom"],
            13,
            0,
            14,
            0.92,
          ],
        },
      },
      before,
    );
  }
  let matrix: ArrayLike<number> | undefined;
  map.addLayer({
    id: "sky-camera",
    type: "custom",
    renderingMode: "3d",
    render(_gl, { defaultProjectionData }) {
      matrix = defaultProjectionData.mainMatrix;
    },
  });
  let failed = false;
  let active = false;
  function setTerrain(enabled: boolean) {
    if (active === enabled || failed) return;
    active = enabled;
    if (enabled && !map.getSource("sky-dem")) {
      const dem = {
        type: "raster-dem" as const,
        tiles: [terrainURL],
        tileSize: 256,
        encoding: "terrarium" as const,
        maxzoom: 14,
      };
      map.addSource("sky-dem", dem);
      // MapLibre needs a separate source for relief shading and terrain meshes.
      map.addSource("sky-shading", { ...dem, maxzoom: 12 });
      map.addLayer(
        {
          id: "sky-relief",
          type: "hillshade",
          source: "sky-shading",
          paint: {
            "hillshade-exaggeration": 0.48,
            "hillshade-shadow-color": "#030b19",
            "hillshade-highlight-color": "#96bdd4",
            "hillshade-accent-color": "#13283c",
          },
        },
        map
          .getStyle()
          .layers.find((l) => l.type === "line" || l.type === "symbol")?.id,
      );
    }
    map.setLayoutProperty(
      "sky-relief",
      "visibility",
      enabled ? "visible" : "none",
    );
    map.setTerrain(enabled ? { source: "sky-dem", exaggeration: 1 } : null);
    container.dataset.terrain = enabled ? "on" : "off";
  }
  return {
    setTerrain,
    fallback() {
      setTerrain(false);
      failed = true;
      container.dataset.terrain = "unavailable";
    },
    get matrix() {
      return matrix;
    },
  };
}
