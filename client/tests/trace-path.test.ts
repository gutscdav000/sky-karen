// The trace path of flight mode: points, great circles, antimeridian, colours,
// framing, and that the three.js lines free their GPU resources.
import { describe, expect, test } from "vitest";
import { PerspectiveCamera } from "three";
import { toTrace } from "../src/data/live/trace.ts";
import type { TraceLeg } from "../src/domain/trace.ts";
import {
  ALTITUDE_STOPS,
  altitudeGradient,
  GROUND_COLOR,
  altitudeColor,
  arcDeg,
  cssColor,
  densify,
  legPoints,
  pathFrame,
  splitAntimeridian,
  tracePaths,
  type PathPoint,
} from "../src/rendering/trace/path.ts";
import { traceLines } from "../src/rendering/trace/mesh.ts";
import { OrbitCamera } from "../src/rendering/camera/orbit.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";

const trace = toTrace(fixture as Parameters<typeof toTrace>[0]);
const air = (lon: number, lat: number, altitude = 30000): PathPoint => ({
  lon,
  lat,
  altitude,
  ground: false,
});

function leg(points: Partial<Record<keyof TraceLeg, unknown[]>>): TraceLeg {
  const n = points.t!.length;
  const fill = <T>(v: T) => Array<T>(n).fill(v);
  return {
    start: 0,
    end: 0,
    ongoing: false,
    t: points.t as number[],
    lat: (points.lat ?? fill(0)) as number[],
    lon: (points.lon ?? fill(0)) as number[],
    alt: (points.alt ?? fill(null)) as (number | null)[],
    gs: fill(null),
    trk: fill(null),
    gnd: (points.gnd ?? fill(false)) as boolean[],
  };
}

describe("leg points", () => {
  test("altitude in feet; ground and unknown altitude lie on the surface", () => {
    const points = legPoints(
      leg({
        t: [1, 2, 3, 4],
        lon: [1, 2, 3, 4],
        lat: [5, 6, 7, 8],
        alt: [null, 3048, 10668, 120],
        gnd: [false, false, false, true],
      }),
    );
    expect(points.map((p) => p.ground)).toEqual([true, false, false, true]);
    expect(points[0].altitude).toBe(0);
    expect(points[1].altitude).toBeCloseTo(10000, 6);
    expect(points[2].altitude).toBeCloseTo(35000, 6);
    expect(points[3].altitude).toBe(0);
    expect(points.map((p) => [p.lon, p.lat])).toEqual([
      [1, 5],
      [2, 6],
      [3, 7],
      [4, 8],
    ]);
  });

  test("every fixture leg becomes its own path; legs are not joined", () => {
    const paths = tracePaths(trace);
    expect(paths).toHaveLength(2);
    // Each path starts and ends at its leg's first and last report.
    trace.legs.forEach((l, i) => {
      const p = paths[i];
      expect([p[0].lon, p[0].lat]).toEqual([l.lon[0], l.lat[0]]);
      const last = l.t.length - 1;
      expect([p.at(-1)!.lon, p.at(-1)!.lat]).toEqual([
        l.lon[last],
        l.lat[last],
      ]);
    });
  });

  test("a leg with one point draws nothing", () => {
    const one = { ...trace, legs: [leg({ t: [1] }), trace.legs[0]] };
    expect(tracePaths(one)).toHaveLength(1);
  });
});

describe("great circles", () => {
  test("densify keeps steps short and follows the great circle", () => {
    // New York to London: the great circle passes well north of both.
    const points = densify([air(-74, 40.7, 0), air(-0.1, 51.5, 36000)], 0.5);
    for (let i = 1; i < points.length; i++)
      expect(
        arcDeg(
          [points[i - 1].lon, points[i - 1].lat],
          [points[i].lon, points[i].lat],
        ),
      ).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(Math.max(...points.map((p) => p.lat))).toBeGreaterThan(51.5);
    expect(points[0]).toEqual(air(-74, 40.7, 0));
    expect(points.at(-1)).toEqual(air(-0.1, 51.5, 36000));
    // Altitude rises steadily between the ends.
    for (let i = 1; i < points.length; i++)
      expect(points[i].altitude).toBeGreaterThanOrEqual(points[i - 1].altitude);
  });

  test("close points stay as they are", () => {
    const points = [air(0, 0), air(0.1, 0.1), air(0.2, 0.2)];
    expect(densify(points)).toEqual(points);
  });

  test("inserted points are on the ground only between two ground points", () => {
    const g = { ...air(0, 0, 0), ground: true };
    const between = densify([g, { ...g, lon: 2 }], 0.5).slice(1, -1);
    expect(between.every((p) => p.ground)).toBe(true);
    const climb = densify([g, air(2, 0, 5000)], 0.5).slice(1, -1);
    expect(climb.some((p) => p.ground)).toBe(false);
  });

  test("densify crosses the antimeridian the short way", () => {
    const points = densify([air(179, 10), air(-179, 10)], 0.5);
    expect(points.length).toBeGreaterThan(2);
    // No point strays toward longitude 0.
    expect(points.every((p) => Math.abs(p.lon) > 178.9)).toBe(true);
  });
});

describe("antimeridian split", () => {
  test("a crossing ends one run at +180 and starts the next at -180", () => {
    const runs = splitAntimeridian([
      air(178, 10, 1000),
      air(179, 11, 2000),
      air(-179, 13, 4000),
      air(-178, 14, 5000),
    ]);
    expect(runs).toHaveLength(2);
    expect(runs[0].map((p) => p.lon)).toEqual([178, 179, 180]);
    expect(runs[1].map((p) => p.lon)).toEqual([-180, -179, -178]);
    // Halfway between 179 and -179: interpolated latitude and altitude.
    expect(runs[0][2].lat).toBeCloseTo(12);
    expect(runs[1][0].lat).toBeCloseTo(12);
    expect(runs[0][2].altitude).toBeCloseTo(3000);
  });

  test("a westward crossing ends at -180 and starts at +180", () => {
    const runs = splitAntimeridian([air(-179.5, 0), air(179.5, 0)]);
    expect(runs.map((r) => r.map((p) => p.lon))).toEqual([
      [-179.5, -180],
      [180, 179.5],
    ]);
  });

  test("longitudes outside ±180 are wrapped; a path without a crossing is one run", () => {
    const runs = splitAntimeridian([air(190, 0), air(200, 0)]);
    expect(runs).toHaveLength(1);
    expect(runs[0].map((p) => p.lon)).toEqual([-170, -160]);
    expect(splitAntimeridian([])).toEqual([]);
  });
});

describe("altitude colour", () => {
  test("ground and unknown altitude are neutral", () => {
    expect(altitudeColor({ altitude: 0, ground: true })).toEqual(GROUND_COLOR);
    expect(altitudeColor({ altitude: 30000, ground: true })).toEqual(
      GROUND_COLOR,
    );
  });

  test("the ramp hits its stops, blends between them, and clamps", () => {
    for (const [ft, color] of ALTITUDE_STOPS)
      altitudeColor(air(0, 0, ft)).forEach((c, i) =>
        expect(c).toBeCloseTo(color[i], 9),
      );
    const [, low] = ALTITUDE_STOPS[0],
      [, next] = ALTITUDE_STOPS[1];
    const mid = altitudeColor(air(0, 0, ALTITUDE_STOPS[1][0] / 2));
    mid.forEach((c, i) => expect(c).toBeCloseTo((low[i] + next[i]) / 2));
    expect(altitudeColor(air(0, 0, 60000))).toEqual(ALTITUDE_STOPS.at(-1)![1]);
    expect(altitudeColor(air(0, 0, -100))).toEqual(low);
  });

  test("no airborne colour is the ground colour", () => {
    for (let ft = 0; ft <= 45000; ft += 500)
      expect(altitudeColor(air(0, 0, ft))).not.toEqual(GROUND_COLOR);
  });

  test("css colour", () => {
    expect(cssColor([1, 0.5, 0])).toBe("rgb(255,128,0)");
  });
});

describe("framing", () => {
  test("the center lies between the legs and the radius covers them", () => {
    const paths = tracePaths(trace);
    const { center, points, radiusDeg } = pathFrame(paths);
    // Madrid ↔ Frankfurt ↔ Biarritz: the middle is over France.
    expect(center.lon).toBeGreaterThan(-4);
    expect(center.lon).toBeLessThan(9);
    expect(center.lat).toBeGreaterThan(43);
    expect(center.lat).toBeLessThan(50.1);
    for (const p of paths.flat())
      expect(
        arcDeg([center.lon, center.lat], [p.lon, p.lat]),
      ).toBeLessThanOrEqual(radiusDeg + 1e-9);
    expect(points.length).toBeLessThanOrEqual(256);
    expect(points.at(-1)).toMatchObject({
      lon: paths[1].at(-1)!.lon,
      lat: paths[1].at(-1)!.lat,
    });
  });

  test("a path across the antimeridian is centered on it, not on longitude 0", () => {
    const { center, radiusDeg } = pathFrame([
      [air(170, 0), air(175, 0)],
      [air(-175, 0), air(-170, 0)],
    ]);
    expect(Math.abs(center.lon)).toBeCloseTo(180, 6);
    expect(radiusDeg).toBeCloseTo(10, 6);
  });

  test("the sample keeps at most `max` points", () => {
    const long = [Array.from({ length: 1000 }, (_, i) => air(i / 100, 0))];
    expect(pathFrame(long, 100).points.length).toBeLessThanOrEqual(101);
  });

  test("the camera frames the path around the given center, also after a resize", () => {
    const camera = new PerspectiveCamera(42, 1440 / 900, 0.001, 100);
    const orbit = new OrbitCamera();
    orbit.resize(camera, 1440, 900);
    const { center, points } = pathFrame(tracePaths(trace));
    orbit.frame(points, false, 0, center);
    const rad = Math.PI / 180;
    expect(orbit.pose.lon / rad).toBeCloseTo(center.lon, 6);
    expect(orbit.pose.lat / rad).toBeCloseTo(center.lat, 6);
    const range = orbit.pose.range;
    orbit.resize(camera, 1440, 900);
    expect(orbit.pose.lon / rad).toBeCloseTo(center.lon, 6);
    expect(orbit.pose.range).toBeCloseTo(range, 6);
  });
});

describe("three.js lines", () => {
  test("one line per leg, with a colour per point, raised like the aircraft", () => {
    const paths = tracePaths(trace);
    const lines = traceLines(paths, 60, 0.0002);
    expect(lines.group.children).toHaveLength(2);
    const line = lines.group.children[1] as unknown as {
      geometry: { attributes: Record<string, { count: number }> };
    };
    // Line2 stores segments: n points make n - 1 instances.
    expect(line.geometry.attributes.instanceStart.count).toBe(
      paths[1].length - 1,
    );
    expect(line.geometry.attributes.instanceColorStart.count).toBe(
      paths[1].length - 1,
    );
    lines.dispose();
  });

  test("dispose frees every geometry and the material, and detaches the group", () => {
    const paths = tracePaths(trace);
    const parent = traceLines([], 1, 0).group;
    const lines = traceLines(paths, 60, 0.0002);
    parent.add(lines.group);
    const freed: string[] = [];
    const meshes = [...lines.group.children] as unknown as {
      geometry: { addEventListener(e: "dispose", f: () => void): void };
      material: { addEventListener(e: "dispose", f: () => void): void };
    }[];
    meshes.forEach((m, i) =>
      m.geometry.addEventListener("dispose", () => freed.push(`geometry ${i}`)),
    );
    meshes[0].material.addEventListener("dispose", () =>
      freed.push("material"),
    );
    lines.dispose();
    expect(freed.sort()).toEqual(["geometry 0", "geometry 1", "material"]);
    expect(lines.group.parent).toBeNull();
    expect(lines.group.children).toHaveLength(0);
    // A second dispose frees nothing more.
    lines.dispose();
    expect(freed).toHaveLength(3);
  });
});

describe("altitudeGradient", () => {
  test("places every stop at its share of the altitude range", () => {
    expect(altitudeGradient()).toBe(
      "linear-gradient(to right, rgb(74,222,128) 0%, rgb(250,204,20) 25%, " +
        "rgb(250,112,133) 62.5%, rgb(232,120,250) 100%)",
    );
  });
});
