import { test } from "vitest";
import assert from "node:assert/strict";
import { geoDistance } from "d3-geo";
import { simCount } from "../src/data/simulation/scale.ts";
import { coord, scheduled, simulate } from "../src/data/simulation/flights.ts";

test("simCount reads the URL only in development", () => {
  assert.equal(simCount("?simCount=12000", true), 12000);
  assert.equal(simCount("?simCount=12000", false), undefined);
  assert.equal(simCount("", true), undefined);
  assert.equal(simCount("?simCount=abc", true), undefined);
  assert.equal(simCount("?simCount=-5", true), undefined);
  assert.equal(simCount("?simCount=12.5", true), 12);
  assert.equal(simCount("?simCount=999999", true), 50000);
});

test("simulate keeps the schedule and adds valid synthetic flights", () => {
  const base = scheduled();
  assert.equal(simulate(undefined).length, base.length);
  assert.equal(simulate(10).length, base.length);
  const many = simulate(2000);
  assert.equal(many.length, 2000);
  assert.deepEqual(
    many.slice(0, base.length).map((f) => f.id),
    base.map((f) => f.id),
  );
  assert.equal(new Set(many.map((f) => f.id)).size, many.length);
  for (const f of many.slice(base.length)) {
    assert.ok(f.airline && f.duration > 0);
    assert.notEqual(f.from, f.to);
    assert.ok(geoDistance(f.path(0), coord(f.from)) < 1e-8);
    assert.ok(geoDistance(f.path(1), coord(f.to)) < 1e-8);
  }
  // The same count gives the same fleet.
  assert.deepEqual(
    simulate(2000).map((f) => [f.id, f.from, f.to, f.offset]),
    many.map((f) => [f.id, f.from, f.to, f.offset]),
  );
});
