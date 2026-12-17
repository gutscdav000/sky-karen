import { test } from "vitest";
import assert from "node:assert/strict";
import {
  clock,
  flightTrack,
  start,
  SimSource,
  type Flight,
} from "../src/data.ts";
import { geoDistance } from "d3-geo";

const source = new SimSource();
const flights = source.flights();
const km = (a: [number, number], b: [number, number]) =>
  geoDistance(a, b) * 6371;
const at = (f: Flight, t: number) => {
  const { lon, lat } = f.position(t);
  return [lon, lat] as [number, number];
};

test("the simulator can seek and change speed", () => {
  assert.deepEqual(source.capabilities, { seek: true, speed: true });
  let calls = 0;
  const stop = source.subscribe(() => calls++);
  stop();
  assert.equal(calls, 0);
  assert.equal(source.flights(), flights);
});

test("every flight has unique identification and a valid route", () => {
  assert.equal(new Set(flights.map((f) => f.callsign)).size, flights.length);
  assert.equal(new Set(flights.map((f) => f.icao24)).size, flights.length);
  for (const f of flights) {
    assert.match(f.icao24, /^[0-9a-f]{6}$/);
    assert.ok(f.meta?.airline && f.meta.model);
    const { route, plan } = f;
    assert.ok(route && plan);
    const first = plan.at(0),
      last = plan.at(1);
    assert.ok(km([first.lon, first.lat], route.from.point) < 1e-4);
    assert.ok(km([last.lon, last.lat], route.to.point) < 1e-4);
    assert.equal(first.altitude, 0);
    assert.equal(last.altitude, 0);
    const middle = plan.at(0.5).altitude;
    assert.ok(middle > 0 && middle <= 41000);
  }
});

test("all routes loop during playback and scrubbing", () => {
  for (const f of flights) {
    const plan = f.plan!;
    for (const t of [0, 1, start, 86399]) {
      const p = plan.progress(t);
      assert.ok(p >= 0 && p < 1);
      const position = f.position(t);
      const point = plan.at(p);
      assert.ok(
        km([position.lon, position.lat], [point.lon, point.lat]) < 1e-6,
      );
      assert.equal(position.altitude, point.altitude);
    }
  }
  assert.equal(clock(86400), "00:00:00");
});

test("position reports the heading and speed of travel", () => {
  for (const f of flights) {
    // Five minutes in, AA742 is past the bend at its waypoint.
    const t = start + 300;
    const before = f.position(t);
    assert.ok(before.heading >= 0 && before.heading < 360, f.callsign);
    assert.ok(before.speed! > 400 && before.speed! < 500, f.callsign);
    // One minute later the aircraft is ahead along its heading.
    const after = f.position(t + 60);
    const moved = km([before.lon, before.lat], [after.lon, after.lat]);
    const expected = (before.speed! * 1.852) / 60;
    // Short legs near an endpoint can wrap around to the departure.
    if (f.plan!.progress(t + 60) < f.plan!.progress(t)) continue;
    assert.ok(Math.abs(moved - expected) < expected * 0.2, f.callsign);
    const rad = Math.PI / 180;
    const north = (after.lat - before.lat) * rad;
    const east = (after.lon - before.lon) * rad * Math.cos(before.lat * rad);
    const bearing = (Math.atan2(east, north) / rad + 360) % 360;
    const error = Math.abs(((bearing - before.heading + 540) % 360) - 180);
    assert.ok(error < 2, `${f.callsign} heading off by ${error}°`);
  }
});

test("Tampa has an arrival, departure and overflight near the airport at playback start", () => {
  const tampa = flights
    .flatMap((f) => (f.route ? [f.route.from, f.route.to] : []))
    .find((a) => a.code === "TPA")!;
  const local = flights.filter((f) => km(at(f, start), tampa.point) < 15);
  const code = (f: Flight) => [f.route?.from.code, f.route?.to.code];
  assert.ok(local.some((f) => code(f)[0] === "TPA"));
  assert.ok(local.some((f) => code(f)[1] === "TPA"));
  assert.ok(local.some((f) => !code(f).includes("TPA")));
});

test("a flight without a plan frames on its current position", () => {
  const position = { lon: 10, lat: 50, altitude: 30000, heading: 90 };
  const live: Flight = {
    icao24: "abc123",
    callsign: "TEST1",
    route: null,
    position: () => position,
  };
  assert.deepEqual(flightTrack(live, 0), [position]);
  const planned = flightTrack(flights[0], 0);
  assert.equal(planned.length, 201);
  assert.deepEqual(planned[100], flights[0].plan!.at(0.5));
});
