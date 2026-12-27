// F-26: the solar position behind the day/night terminator.
//
// The reference is NASA JPL Horizons, not this code: the Sun's apparent
// declination and local apparent hour angle (observer quantities 2 and 42)
// seen from 0° N 0° E at sea level. The Sun is overhead at longitude
// -15° x the hour angle.
import { describe, expect, test } from "vitest";
import { subsolarPoint } from "../src/domain/sun.ts";

const horizons: [utc: string, declination: number, hourAngle: number][] = [
  ["2024-02-29T12:00:00Z", -7.67303768, -0.206593182],
  ["2025-11-03T06:00:00Z", -15.149372348, -5.726241643],
  ["2026-02-11T18:00:00Z", -13.844698064, 5.763952356],
  ["2026-03-20T14:46:00Z", 0.000094539, 2.64340746],
  ["2026-06-21T00:00:00Z", 23.436565629, 11.971544376],
  ["2026-06-21T12:00:00Z", 23.438807182, -0.030292451],
  ["2026-09-23T03:30:00Z", -0.055328165, -8.375079948],
  ["2026-12-21T21:15:00Z", -23.436689749, 9.279165923],
  ["2030-07-04T09:45:00Z", 22.848667816, -2.324648653],
];
/** Degrees. The Sun's disc is 0.53° wide; the Earth turns 0.05° in 12 s. */
const TOLERANCE = 0.05;
const unix = (utc: string) => Date.parse(utc) / 1000;
const turn = (degrees: number) => ((((degrees + 180) % 360) + 360) % 360) - 180;

describe("subsolarPoint", () => {
  test.each(horizons)("matches JPL Horizons at %s", (utc, dec, ha) => {
    const { lon, lat } = subsolarPoint(unix(utc));
    expect(Math.abs(lat - dec)).toBeLessThan(TOLERANCE);
    expect(Math.abs(turn(lon + 15 * ha))).toBeLessThan(TOLERANCE);
    expect(Math.abs(lon)).toBeLessThanOrEqual(180);
  });

  test("moves west by 15 degrees an hour, also across the antimeridian", () => {
    const start = unix("2026-06-21T00:00:00Z");
    for (let h = 0; h < 24; h++) {
      const a = subsolarPoint(start + h * 3600),
        b = subsolarPoint(start + (h + 1) * 3600);
      expect(turn(a.lon - b.lon)).toBeCloseTo(15, 1);
    }
  });
});
