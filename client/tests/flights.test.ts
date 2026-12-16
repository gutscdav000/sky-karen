import { test } from "vitest";
import assert from "node:assert/strict";
import {
  flights,
  clock,
  start,
  progress,
  altitude,
  coord,
} from "../src/data.ts";
import { geoDistance } from "d3-geo";

test("every flight has unique identification and a valid route", () => {
  assert.equal(new Set(flights.map((f) => f.id)).size, flights.length);
  for (const f of flights) {
    assert.ok(f.duration > 0 && f.airline);
    assert.ok(geoDistance(f.path(0), coord(f.from)) < 1e-8);
    assert.ok(geoDistance(f.path(1), coord(f.to)) < 1e-8);
    assert.equal(altitude(f, 0), 0);
    assert.equal(altitude(f, 1), 0);
    assert.ok(altitude(f, 0.5) > 0 && altitude(f, 0.5) <= f.alt);
  }
});
test("all routes loop during playback and scrubbing", () => {
  for (const f of flights) {
    for (const t of [0, 1, start, 86399]) {
      const p = progress(f, t);
      assert.ok(p >= 0 && p < 1);
      assert.ok(Math.abs(p - progress(f, t + f.duration)) < 1e-9);
    }
  }
  assert.equal(clock(86400), "00:00:00");
});

test("Tampa has an arrival, departure and overflight near the airport at playback start", () => {
  const local = flights.filter(
    (f) => geoDistance(f.path(progress(f, start)), coord("TPA")) * 6371 < 15,
  );
  assert.ok(local.some((f) => f.from === "TPA"));
  assert.ok(local.some((f) => f.to === "TPA"));
  assert.ok(local.some((f) => f.from !== "TPA" && f.to !== "TPA"));
});
