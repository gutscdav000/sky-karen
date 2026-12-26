// The aircraft category (F-23): only from reliable metadata, never a guess.
import { describe, expect, test } from "vitest";
import {
  CATEGORIES,
  airlineDesignator,
  categoryOf,
  registrationOf,
} from "../src/domain/category.ts";
import type { Flight } from "../src/domain/flight.ts";
import { flights as simulated } from "../src/data/simulation/flights.ts";

const flight = (model?: string, callsign = "", icao24 = "4ca1b2"): Flight => ({
  icao24,
  callsign: callsign || icao24.toUpperCase(),
  meta: model ? { model } : undefined,
  route: null,
  position: () => ({ lon: 0, lat: 0, altitude: 0, heading: 0 }),
});

describe("categoryOf", () => {
  test.each([
    ["A320", "DLH4AB", "passenger"],
    ["B738", "RYR12KP", "passenger"],
    // An airline with freighters, on a type that no freighter shares.
    ["A388", "UAE1", "passenger"],
    ["B789", "ANA7", "passenger"],
    ["A20N", "THY4KP", "passenger"],
    // An all-cargo airline, whatever the type.
    ["B763", "FDX1234", "cargo"],
    [undefined, "UPS204", "cargo"],
    ["A3ST", "", "cargo"],
    ["C17", "", "military"],
    ["A332", "RRR2201", "military"],
    ["GLF5", "", "business"],
    ["C172", "", "general"],
    // Flight schools use airline-style callsigns too.
    ["C172", "CXK123", "general"],
    // A feeder type of an airline that carries only cargo.
    ["C208", "FDX8012", "cargo"],
    ["EC35", "CHX15", "helicopter"],
    ["GLID", "", "glider"],
    ["BALL", "", "lighter-than-air"],
    ["DRON", "", "drone"],
    ["Q9", "", "drone"],
    ["SERV", "", "ground"],
    ["GYRO", "", "other"],
  ])("%s flying as %j is %s", (model, callsign, expected) => {
    expect(categoryOf(flight(model, callsign))).toBe(expected);
  });

  test.each([
    ["no metadata at all", undefined, ""],
    ["a designator that no list has", "ZZZZ", ""],
    ["an airliner without an airline callsign", "A320", ""],
    ["an airliner of an operator that is not listed", "A320", "QZQ12"],
    ["a type with factory freighters, airline flying both", "B77L", "QTR8155"],
    ["a type with converted freighters, airline flying both", "B738", "ASA12"],
    // The A320, A319, B737-700 and E190 also fly as converted freighters.
    ["an A320 of an airline flying both", "A320", "AFR123"],
    ["a B737 of an airline flying both", "B737", "WJA12"],
    ["a 777-300ER of an airline flying both", "B77W", "UAE1"],
    ["a feeder type under an airline callsign", "C208", "QZQ12"],
    // Airlines fly these too: a missing operator does not tell the use.
    ["a feeder type without a callsign", "C208", ""],
    ["a feeder type without a callsign", "PC12", ""],
    ["a feeder type under its registration", "PC12", "N412PC"],
  ])("%s stays unknown", (_, model, callsign) => {
    expect(categoryOf(flight(model, callsign))).toBe("unknown");
  });

  test("an address in a military block is military, whatever the type", () => {
    expect(categoryOf(flight("B737", "", "ae115d"))).toBe("military");
    expect(categoryOf(flight(undefined, "", "43c001"))).toBe("military");
    expect(categoryOf(flight(undefined, "", "adf7c7"))).toBe("unknown");
    expect(categoryOf(flight(undefined, "", "adf7c8"))).toBe("military");
  });

  test("the address shown for a missing callsign is no airline callsign", () => {
    // DAF1.. would read as the Danish Air Force.
    const f = flight(undefined, "", "daf123");
    expect(airlineDesignator(f)).toBeUndefined();
    expect(categoryOf(f)).toBe("unknown");
  });

  test("a source that knows the category states it", () => {
    expect(new Set(simulated.map(categoryOf))).toEqual(new Set(["passenger"]));
  });

  test("every category has one id and one label", () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual([
      "passenger",
      "cargo",
      "military",
      "business",
      "general",
      "helicopter",
      "glider",
      "lighter-than-air",
      "drone",
      "ground",
      "other",
      "unknown",
    ]);
    expect(new Set(CATEGORIES.map((c) => c.label)).size).toBe(12);
  });
});

describe("registrationOf", () => {
  // Pairs as ADSB.lol reports them; US addresses encode the N-number.
  test.each([
    ["a00001", "N1"],
    ["a00002", "N1A"],
    ["a00003", "N1AA"],
    ["adf7c7", "N99999"],
  ])("%s is %s", (icao24, registration) => {
    expect(registrationOf(flight(undefined, "", icao24))).toBe(registration);
  });

  test("other countries need loaded details; they win over the address", () => {
    expect(registrationOf(flight("A320", "DLH4AB", "3c6444"))).toBeUndefined();
    const details = { registration: "D-AIUA", route: null, sources: [] };
    expect(registrationOf(flight(), details)).toBe("D-AIUA");
  });
});
