import { expect, test } from "vitest";
import {
  LabelPlacer,
  feetTag,
  levelTag,
  mapLabel,
  type LabelItem,
} from "../src/rendering/aircraft/labels.ts";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const WIDTH = 402;
const plane = (id: string, x: number, y: number): LabelItem => ({
  id,
  x,
  y,
  half: 20,
  width: 50,
  height: 24,
});
const ids = (items: LabelItem[], placer: LabelPlacer, selected = -1) =>
  placer
    .place(items, selected, WIDTH)
    .map((s) => items[s.index].id)
    .sort();

test("aircraft with room around them all get a tag on the right", () => {
  const items = [plane("a", 60, 100), plane("b", 60, 200)];
  const spots = new LabelPlacer().place(items, -1, WIDTH);
  expect(spots.map((s) => [s.index, s.left > 60])).toEqual([
    [0, true],
    [1, true],
  ]);
});

test("tags cover no other tag and no other aircraft in dense traffic", () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const items = Array.from({ length: 60 }, (_, i) =>
    plane("p" + i, random() * WIDTH, random() * 700),
  );
  const spots = new LabelPlacer().place(items, -1, WIDTH);
  expect(spots.length).toBeGreaterThan(3);
  expect(spots.length).toBeLessThan(30);
  for (const s of spots) {
    expect(s.left).toBeGreaterThanOrEqual(0);
    expect(s.left + 50).toBeLessThanOrEqual(WIDTH);
    for (const o of spots)
      if (o !== s)
        expect(
          Math.abs(o.left - s.left) >= 50 || Math.abs(o.top - s.top) >= 24,
        ).toBe(true);
    items.forEach((p, i) => {
      if (i === s.index) return;
      const over =
        p.x > s.left && p.x < s.left + 50 && p.y > s.top && p.y < s.top + 24;
      expect(over).toBe(false);
    });
  }
});

test("a tag moves to the left at the right edge or beside another aircraft", () => {
  const left = (items: LabelItem[]) =>
    new LabelPlacer().place(items, -1, WIDTH).find((s) => s.index === 0)!.left;
  expect(left([plane("a", 380, 100)])).toBeLessThan(380);
  expect(left([plane("a", 200, 100), plane("b", 250, 100)])).toBeLessThan(200);
});

test("the selected aircraft always gets its tag, and first", () => {
  const items = Array.from({ length: 9 }, (_, i) =>
    plane("p" + i, 180 + (i % 3) * 20, 180 + Math.floor(i / 3) * 20),
  );
  expect(new LabelPlacer().place(items, 4, WIDTH)[0].index).toBe(4);
});

test("a shown tag stays where a new one would not appear", () => {
  // Blocked on the left by the screen edge, so only the right side counts.
  const items = (y: number) => [plane("a", 20, 100), plane("b", 20, y)];
  const near = 130; // The tags are 6 px apart: less than the clearance.
  expect(ids(items(near), new LabelPlacer())).toEqual(["a"]);
  const placer = new LabelPlacer();
  expect(ids(items(200), placer)).toEqual(["a", "b"]);
  expect(ids(items(near), placer)).toEqual(["a", "b"]);
  expect(ids(items(110), placer)).toHaveLength(1);
});

// B-7: the label text.
const at = (altitude: number) => ({ altitude });
const unknown = { altitude: 0, altitudeKnown: false };

test("the globe label is a flight level of three digits", () => {
  expect(levelTag(at(35000))).toBe("FL350");
  expect(levelTag(at(3500))).toBe("FL035");
  expect(levelTag(at(400))).toBe("FL004");
});

test("the map label gives the callsign and the altitude in feet", () => {
  expect(feetTag(at(3500))).toBe("3500 ft");
  expect(mapLabel("DLH4AB", at(35000))).toBe("DLH4AB · 35000 ft");
});

test("an unknown altitude leaves the altitude part out of every label", () => {
  expect(levelTag(unknown)).toBe("");
  expect(feetTag(unknown)).toBe("");
  expect(mapLabel("DLH4AB", unknown)).toBe("DLH4AB");
});

test("a reported altitude of zero is not an unknown one", () => {
  expect(levelTag(at(0))).toBe("FL000");
  expect(feetTag(at(0))).toBe("0 ft");
  expect(mapLabel("DLH4AB", at(0))).toBe("DLH4AB · 0 ft");
  expect(mapLabel("DLH4AB", { altitude: 0, altitudeKnown: true })).toBe(
    "DLH4AB · 0 ft",
  );
});

test.each([
  { where: "in the air", gnd: 0 as const, map: "A1B2C3", globe: "" },
  {
    where: "on the ground",
    gnd: 1 as const,
    map: "A1B2C3 · Ground",
    globe: "GND",
  },
])(
  "a live aircraft $where whose report has no altitude shows none",
  ({ gnd, map, globe }) => {
    const body = structuredClone(fullJson) as LiveResponse;
    body.upd.gnd[2] = gnd;
    const source = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", () =>
        Promise.reject(new Error("unused")),
      ),
      motion: {},
      fixedPollS: false,
    });
    source.onPoll({
      kind: "data",
      body,
      sentS: body.server_time,
      receivedS: body.server_time,
    });
    // The fixture reports DLH4AB at 10,668 m and A1B2C3 with no altitude.
    const [dlh, , silent] = source.flights();
    silent.position(1797432599); // the first drawn frame starts the fade-in
    for (const t of [1797432600, 1797432640]) {
      const drawn = silent.position(t);
      expect(drawn.opacity).toBe(1);
      expect(mapLabel(silent.callsign, drawn)).toBe(map);
      expect(levelTag(drawn)).toBe(globe);
      expect(levelTag(dlh.position(t))).toBe("FL350");
    }
    // Not drawn (no such time in the feed): still no made-up altitude.
    expect(silent.position(0).opacity).toBe(0);
    expect(mapLabel(silent.callsign, silent.position(0))).not.toContain("ft");
  },
);
