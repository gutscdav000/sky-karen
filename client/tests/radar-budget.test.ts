import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  LOADS,
  directImagesPerDay,
  edgeCachedGiB,
  monthlyGiB,
  overageUsd,
  relayRequestsPerDay,
  tileRequestsPerDay,
  tilesInView,
} from "./radar-budget.ts";

// The request and cost figures of docs/weather-radar-feasibility.md. The
// expected values are worked out by hand from the inputs in that report.

/** Environment Canada: contact us at 86,400 requests per day or more. */
const DAILY_LIMIT = 86_400;

describe("weather radar budget", () => {
  test("a relay asks the provider 1,944 times a day", () => {
    // 1,440 time checks + 240 frames x 2 sizes + 24 coverage masks.
    expect(relayRequestsPerDay()).toBe(1_944);
    expect(relayRequestsPerDay() / DAILY_LIMIT).toBeLessThan(0.03);
  });

  test("direct images reach the provider's limit at 180 viewers", () => {
    // Per viewer and frame: 1 time check + 1 image; 240 frames a day.
    expect(directImagesPerDay(179)).toBeLessThan(DAILY_LIMIT);
    expect(directImagesPerDay(180)).toBe(DAILY_LIMIT);
  });

  test("tiles for one view: a full grid plus one row and column", () => {
    expect(tilesInView(1440, 900)).toBe(35);
    expect(tilesInView(390, 844)).toBe(15);
    expect(tilesInView(256, 256)).toBe(4);
  });

  test("direct tiles reach the limit with two desktop viewers", () => {
    // 35 tiles x (10 frames + 60 view changes) x 24 h.
    expect(tileRequestsPerDay(1, 1440, 900)).toBe(58_800);
    expect(tileRequestsPerDay(2, 1440, 900)).toBeGreaterThan(DAILY_LIMIT);
  });

  test("bandwidth grows with the viewers, until the edge caches it", () => {
    // 10 images/h x 730 h x 117,379 bytes = 0.798 GiB per viewer.
    expect(monthlyGiB(1, "small")).toBeCloseTo(0.798, 3);
    // 500 x 7,300 x 415,127 bytes.
    expect(monthlyGiB(500, "large")).toBeCloseTo(1_411.2, 0);
    // Few viewers: at most one origin fetch per viewer and frame.
    expect(edgeCachedGiB(5)).toBeCloseTo(monthlyGiB(5, "large"), 6);
    // Many: 20 edge locations x both sizes, whatever the number of viewers.
    expect(edgeCachedGiB(500)).toBe(edgeCachedGiB(50_000));
    expect(edgeCachedGiB(500)).toBeCloseTo(72.4, 1);
  });

  test("transfer costs only above the allowance", () => {
    expect(overageUsd(500)).toBe(0);
    expect(overageUsd(600)).toBeCloseTo(1, 6);
  });

  test("the report shows these figures", () => {
    const report = readFileSync(
      new URL("../../docs/weather-radar-feasibility.md", import.meta.url),
      "utf8",
    );
    const n = (x: number) => Math.round(x).toLocaleString("en-US");
    for (const [name, viewers] of Object.entries(LOADS)) {
      expect(report).toContain(
        `| ${name} | ${viewers} | ${n(relayRequestsPerDay())} | ${n(directImagesPerDay(viewers))} | ${n(tileRequestsPerDay(viewers, 1440, 900))} |`,
      );
      const large = monthlyGiB(viewers, "large");
      expect(report).toContain(
        `| ${name} | ${viewers} | ${n(monthlyGiB(viewers, "small"))} GiB | ${n(large)} GiB | ${n(edgeCachedGiB(viewers))} GiB | $${overageUsd(large).toFixed(2)} |`,
      );
    }
  });
});
