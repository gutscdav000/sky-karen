// F-18: the airport board's wording: estimates are named as estimates, and
// what the lists leave out is said.
import { expect, test } from "vitest";
import {
  boardNotes,
  coverageText,
  etaText,
  otherText,
  seenText,
} from "../src/features/airport-board/text.ts";
import type { Board } from "../src/features/airport-board/board.ts";

const NOW = Date.UTC(2026, 11, 27, 14, 0) / 1000;

test("an ETA is worded as an estimate, or as unknown", () => {
  const eta = (min: number) =>
    etaText({ atS: NOW + min * 60, basis: "estimated" }, NOW);
  expect(eta(24)).toEqual({ at: "est. 14:24 UTC", in: "in about 24 min" });
  expect(eta(59.7)).toEqual({
    at: "est. 15:00 UTC",
    in: "in about 1 h 00 min",
  });
  expect(eta(605)).toEqual({
    at: "est. 00:05 UTC",
    in: "in about 10 h 05 min",
  });
  expect(eta(0.2).in).toBe("in under 1 min");
  expect(etaText(undefined, NOW)).toEqual({ at: "ETA unknown", in: "" });
});

test("a departure says when and how it was seen", () => {
  expect(seenText({ atS: NOW, basis: "climb-out" })).toEqual({
    at: "seen 14:00 UTC",
    how: "Climbing out",
  });
  expect(seenText({ atS: NOW, basis: "ground-to-air" }).how).toBe(
    "Left the ground",
  );
});

test("the other airport shows its code, and its city when known", () => {
  const at = (code: string, city: string) =>
    otherText({ code, city, point: [0, 0] });
  expect(at("LHR", "London")).toBe("LHR London");
  expect(at("XXXX", "XXXX")).toBe("XXXX");
  expect(otherText(undefined)).toBe("airport unknown");
});

test("the coverage text gives the counts, and nothing when nothing is missing", () => {
  const board = (coverage: Board["coverage"]): Board => ({
    inbound: [],
    departures: [],
    coverage,
  });
  expect(
    coverageText(
      board({ near: 40, nearWithoutRoute: 12, unobservedDepartures: 1 }),
    ),
  ).toEqual([
    expect.stringMatching(/12 of 40 .* within 100 km have no known route/),
    expect.stringMatching(/^1 more in the air has a route from here/),
  ]);
  expect(
    coverageText(
      board({ near: 40, nearWithoutRoute: 0, unobservedDepartures: 0 }),
    ),
  ).toEqual([]);
});

test("positions held after a pause are called old", () => {
  const notes = boardNotes({
    feed: { status: "ok", attribution: [] },
    coverage: null,
    held: true,
    filtered: false,
  });
  expect(notes).toEqual([expect.stringMatching(/before the pause/)]);
});
