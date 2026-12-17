import { test } from "vitest";
import assert from "node:assert/strict";
import { geoDistance } from "d3-geo";
import { simCount } from "../src/data/simulation/scale.ts";
import { scheduled, simulate } from "../src/data/simulation/flights.ts";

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
    many.slice(0, base.length).map((f) => f.icao24),
    base.map((f) => f.icao24),
  );
  assert.equal(new Set(many.map((f) => f.icao24)).size, many.length);
  assert.equal(new Set(many.map((f) => f.callsign)).size, many.length);
  for (const f of many.slice(base.length)) {
    const { meta, route, plan } = f;
    assert.ok(meta?.airline && route && plan);
    assert.notEqual(route.from.code, route.to.code);
    const first = plan.at(0),
      last = plan.at(1);
    assert.ok(geoDistance([first.lon, first.lat], route.from.point) < 1e-8);
    assert.ok(geoDistance([last.lon, last.lat], route.to.point) < 1e-8);
  }
  // The same count gives the same fleet.
  const key = (f: (typeof many)[number]) => [
    f.icao24,
    f.callsign,
    f.route?.from.code,
    f.route?.to.code,
    f.plan?.progress(0),
  ];
  assert.deepEqual(simulate(2000).map(key), many.map(key));
});
