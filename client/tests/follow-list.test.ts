// F-21: the follow list, kept in this browser.
import { expect, test } from "vitest";
import {
  FOLLOW_KEY,
  MAX_FOLLOWED,
  readFollowed,
  writeFollowed,
} from "../src/features/follow/list.ts";

function storage(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(FOLLOW_KEY, initial);
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

test("the list survives a new page on the same origin", () => {
  const s = storage();
  const list = [
    { icao24: "3c6444", callsign: "DLH4AB" },
    { icao24: "a1b2c3", callsign: "A1B2C3" },
  ];
  writeFollowed(s, list);
  expect(readFollowed(s)).toEqual(list);
});

test("at most five, without duplicates", () => {
  const s = storage(
    JSON.stringify(
      ["1", "1", "2", "3", "4", "5", "6"].map((n) => ({
        icao24: "00000" + n,
        callsign: "X" + n,
      })),
    ),
  );
  expect(MAX_FOLLOWED).toBe(5);
  expect(readFollowed(s).map((f) => f.callsign)).toEqual([
    "X1",
    "X2",
    "X3",
    "X4",
    "X5",
  ]);
});

test("damaged, foreign or missing data gives what is valid", () => {
  for (const raw of [undefined, "", "{", "7", "null", '{"a":1}'])
    expect(readFollowed(storage(raw))).toEqual([]);
  expect(
    readFollowed(
      storage(
        JSON.stringify([
          null,
          { icao24: "<img>", callsign: "X" },
          { icao24: "3C6444", callsign: "X" },
          { icao24: "3c6444", callsign: 5 },
          { icao24: "a1b2c3", callsign: "LONG".repeat(20) },
        ]),
      ),
    ),
  ).toEqual([
    { icao24: "3c6444", callsign: "3C6444" },
    { icao24: "a1b2c3", callsign: "A1B2C3" },
  ]);
});

test("blocked storage is not an error", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  expect(readFollowed(blocked)).toEqual([]);
  expect(() => writeFollowed(blocked, [])).not.toThrow();
  expect(readFollowed(undefined)).toEqual([]);
});
