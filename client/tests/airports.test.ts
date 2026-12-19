import { test } from "vitest";
import assert from "node:assert/strict";
import {
  airportByCode,
  findAirports,
} from "../src/features/flight-search/airports.ts";
test("Tampa can be opened by name or either airport code without flight data", () => {
  for (const query of ["TPA", " ktpa ", "Tampa", "Tampa International"])
    assert.equal(findAirports(query)[0].port.code, "TPA");
  assert.deepEqual(airportByCode("TPA")?.point, airportByCode("KTPA")?.point);
  assert.equal(airportByCode(""), undefined);
  assert.deepEqual(findAirports("BA178"), []);
});
