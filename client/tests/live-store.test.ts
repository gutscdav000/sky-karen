import { describe, expect, test } from "vitest";
import { LiveStore, readRows, toSample } from "../src/data/live/store.ts";
import type { LiveResponse } from "../src/api/types.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import deltaJson from "../../contracts/fixtures/v1/live-delta.json";
import staleJson from "../../contracts/fixtures/v1/live-stale.json";

const full = fullJson as LiveResponse;
const delta = deltaJson as LiveResponse;
const stale = staleJson as LiveResponse;

describe("readRows and toSample", () => {
  test("reads columns by index, with nulls and flags", () => {
    const rows = readRows(full.upd);
    expect(rows.map((r) => r.id)).toEqual(["3c6444", "4ca1b2", "a1b2c3"]);
    expect(rows[2]).toEqual({
      id: "a1b2c3",
      cs: null,
      t: 1797432599,
      lat: 50.04981,
      lon: 8.57004,
      alt: null,
      gs: 0,
      trk: null,
      vr: null,
      gnd: true,
      src: 0,
      sq: null,
      stale: false,
    });
  });

  test("reads the squawk; a server without the column reports none", () => {
    expect(readRows(full.upd).map((r) => r.sq)).toEqual(["1000", "4254", null]);
    const { sq: _, ...older } = full.upd;
    expect(readRows(older).map((r) => r.sq)).toEqual([null, null, null]);
  });

  test("a sample takes the position time, not the snapshot time", () => {
    const [row] = readRows(full.upd);
    expect(toSample(row)).toEqual({
      t: 1797432593,
      gnd: false,
      lat: 50.03412,
      lon: 8.56021,
      alt: 10668,
      gs: 231.5,
      trk: 271.2,
      vr: 0,
    });
  });

  test("a stale row gets no speed, so the model holds it instead of dead-reckoning", () => {
    const [old] = readRows(stale.upd);
    expect(old.stale).toBe(true);
    expect(toSample(old)).toMatchObject({
      t: 1797432773,
      gs: 0,
      vr: 0,
      trk: 270.4,
    });
  });
});

describe("LiveStore", () => {
  test("a full snapshot replaces everything", () => {
    const store = new LiveStore();
    const first = store.apply(full);
    expect(first).toMatchObject({ full: true, removed: [] });
    expect([...store.rows.keys()]).toEqual(["3c6444", "4ca1b2", "a1b2c3"]);
    expect(store.meta.get("4ca1b2")?.type).toBe("B738");
    expect(store.epoch).toBe(812);

    const smaller: LiveResponse = {
      ...full,
      epoch: 900,
      upd: {
        ...full.upd,
        ...Object.fromEntries(
          Object.entries(full.upd).map(([k, v]) => [k, v.slice(0, 1)]),
        ),
      } as LiveResponse["upd"],
      meta: {},
    };
    const change = store.apply(smaller);
    expect(change.removed.sort()).toEqual(["4ca1b2", "a1b2c3"]);
    expect([...store.rows.keys()]).toEqual(["3c6444"]);
    expect(store.meta.size).toBe(0);
  });

  test("a delta upserts upd, removes rm, keeps the rest and adds new meta", () => {
    const store = new LiveStore();
    store.apply(full);
    const change = store.apply(delta);
    expect(change.full).toBe(false);
    expect(change.removed).toEqual(["4ca1b2"]);
    expect(change.upserted.map((r) => r.id)).toEqual(["3c6444", "3c66b1"]);
    expect([...store.rows.keys()].sort()).toEqual([
      "3c6444",
      "3c66b1",
      "a1b2c3",
    ]);
    expect(store.rows.get("3c6444")?.t).toBe(1797432623);
    // Unchanged aircraft keep their row and meta.
    expect(store.rows.get("a1b2c3")?.gnd).toBe(true);
    expect(store.meta.get("3c6444")?.to).toBe("LEMD");
    expect(store.meta.get("3c66b1")?.type).toBe("A21N");
    expect(store.meta.has("4ca1b2")).toBe(false);
    expect(store.epoch).toBe(813);
  });

  test("rm of an unknown aircraft is ignored", () => {
    const store = new LiveStore();
    const change = store.apply({ ...delta, rm: ["ffffff"] });
    expect(change.removed).toEqual([]);
  });
});
