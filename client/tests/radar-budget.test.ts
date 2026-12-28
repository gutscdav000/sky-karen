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

const report = readFileSync(
  new URL("../../docs/weather-radar-feasibility.md", import.meta.url),
  "utf8",
);

describe("weather radar budget", () => {
  test("a relay asks the provider 2,160 times a day", () => {
    // 1,440 time checks + 240 frames x (2 sizes + the frame's own mask).
    expect(relayRequestsPerDay()).toBe(2_160);
    expect(relayRequestsPerDay() / DAILY_LIMIT).toBeLessThan(0.03);
  });

  test("direct images reach the provider's limit at 120 viewers", () => {
    // Per viewer and frame: 1 time check + 1 image + 1 mask; 240 frames a day.
    expect(directImagesPerDay(119)).toBeLessThan(DAILY_LIMIT);
    expect(directImagesPerDay(120)).toBe(DAILY_LIMIT);
  });

  test("tiles for one view: a full grid plus one row and column", () => {
    expect(tilesInView(1440, 900)).toBe(35);
    expect(tilesInView(390, 844)).toBe(15);
    expect(tilesInView(256, 256)).toBe(4);
  });

  test("direct tiles pass the limit with one desktop viewer", () => {
    // 35 tiles x 2 layers (radar, mask) x (10 frames + 60 view changes) x 24 h.
    expect(tileRequestsPerDay(1, 1440, 900)).toBe(117_600);
    expect(tileRequestsPerDay(1, 1440, 900)).toBeGreaterThan(DAILY_LIMIT);
  });

  test("bandwidth grows with the viewers, until the edge caches it", () => {
    // 10 frames/h x 730 h x (117,379 + 53,123 for the mask) bytes.
    expect(monthlyGiB(1, "small")).toBeCloseTo(1.159, 3);
    // 500 x 7,300 x (415,127 + 53,123) bytes.
    expect(monthlyGiB(500, "large")).toBeCloseTo(1_591.7, 1);
    // Few viewers: at most one origin fetch per viewer and frame.
    expect(edgeCachedGiB(5)).toBeCloseTo(monthlyGiB(5, "large"), 6);
    // Many: 20 edge locations x both sizes and the mask, whatever the number of viewers.
    expect(edgeCachedGiB(500)).toBe(edgeCachedGiB(50_000));
    expect(edgeCachedGiB(500)).toBeCloseTo(79.6, 1);
  });

  test("transfer costs only above the allowance", () => {
    expect(overageUsd(500)).toBe(0);
    expect(overageUsd(600)).toBeCloseTo(1, 6);
  });

  test("the report credits both sources of the composite", () => {
    // The US part is NOAA's; section 3 of the licence asks to name it.
    expect(report.replace(/\s+/g, " ")).toContain(
      "Data Source: Environment and Climate Change Canada and the National Oceanic and Atmospheric Administration (NOAA)",
    );
  });

  test("the user sees the licence's own statement beside both names", () => {
    // Section 3 requires this sentence, word for word, when an originator
    // supplies no attribution statement. None was found for NOAA's part.
    const shown = report.split("## What the user sees")[1].split("\n## ")[0];
    expect(shown.replace(/\s+/g, " ")).toContain(
      "Contains information licenced under the Data Server End-use Licence of Environment and Climate Change Canada.",
    );
  });

  test("the report shows these figures", () => {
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
