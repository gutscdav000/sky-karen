// F-21: an aircraft on the ground is drawn at ground level, never below it.
import { describe, expect, test } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { drawnAltitude, groundLabel } from "../src/domain/ground.ts";
import type { Position } from "../src/domain/flight.ts";
import { MotionModel, type MotionSample } from "../src/motion/index.ts";
import { applyBatch, BatchBuilder } from "../src/motion/worker/protocol.ts";
import { createFleet } from "../src/rendering/aircraft/fleet.ts";
import { GlobeJets } from "../src/rendering/aircraft/globe-jets.ts";
import {
  feetTag,
  levelTag,
  mapLabel,
} from "../src/rendering/aircraft/labels.ts";
import { earthPoint, positionPoint } from "../src/rendering/camera/orbit.ts";
import { PerspectiveCamera, Vector3 } from "three";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const full = fullJson as LiveResponse;
const GROUND = "a1b2c3";

const sample = (t: number, over: Partial<MotionSample> = {}): MotionSample => ({
  t,
  lat: 39.86,
  lon: -104.67,
  alt: 1650,
  gs: 70,
  trk: 90,
  vr: -4,
  ...over,
});
/** The model's one aircraft, drawn at time tau. */
const at = (m: MotionModel, tau: number) => m.frame(tau + m.delayS)[0];

describe("the motion model", () => {
  test("a report on the ground is on the surface, whatever its altitude says", () => {
    const m = new MotionModel();
    m.ingest("a", sample(100, { gnd: true, alt: 1655, gs: 5 }), 100);
    m.ingest("a", sample(130, { gnd: true, alt: null, gs: 5 }), 130);
    for (const tau of [100, 115, 130, 150]) expect(at(m, tau).ground).toBe(1);
    // A vertical rate on the ground is noise: the altitude stays.
    expect(at(m, 150).alt).toBe(1655);
  });

  test("a landing without a ground altitude still reaches the surface, without a jump", () => {
    const m = new MotionModel();
    m.ingest("a", sample(100, { gnd: false, alt: 1900 }), 100);
    m.ingest("a", sample(130, { gnd: true, alt: null }), 130);
    let last = Infinity;
    for (let tau = 100; tau <= 130; tau += 1) {
      const s = at(m, tau);
      const height = s.alt * (1 - s.ground);
      expect(height).toBeLessThanOrEqual(last);
      expect(last === Infinity || last - height < 200).toBe(true);
      last = height;
    }
    expect(last).toBe(0);
  });

  test("a take-off leaves the surface between its two reports", () => {
    const m = new MotionModel();
    m.ingest("a", sample(100, { gnd: true, alt: null }), 100);
    m.ingest("a", sample(130, { gnd: false, alt: 2000, vr: 10 }), 130);
    expect(at(m, 100).ground).toBe(1);
    expect(at(m, 115).ground).toBeCloseTo(0.5);
    expect(at(m, 130).ground).toBe(0);
  });

  test("a descent predicted past the last report stops at the surface", () => {
    const m = new MotionModel();
    m.ingest("a", sample(100, { alt: 60, vr: -15 }), 100);
    for (let tau = 100; tau < 160; tau += 5)
      expect(at(m, tau).alt).toBeGreaterThanOrEqual(0);
  });

  test("the worker gets the ground flag", () => {
    const m = new MotionModel();
    const b = new BatchBuilder();
    b.ingest("a", sample(100, { gnd: true }), 100);
    b.ingest("b", sample(100), 100);
    applyBatch(m, b.take(1)!);
    expect(m.frame(100 + m.delayS).map((s) => s.ground)).toEqual([1, 0]);
  });
});

describe("the drawn height", () => {
  const position: Position = {
    lon: -104.67,
    lat: 39.86,
    altitude: 5430,
    heading: 0,
  };

  test("is zero on the ground and never negative", () => {
    expect(drawnAltitude({ ...position, surface: 1 })).toBe(0);
    expect(drawnAltitude({ ...position, surface: 0.5 })).toBe(2715);
    expect(drawnAltitude(position)).toBe(5430);
    expect(drawnAltitude({ ...position, altitude: -1200 })).toBe(0);
  });

  test("places the globe marker on the surface at any height scale", () => {
    for (const scale of [1, 60]) {
      expect(
        positionPoint({ ...position, surface: 1 }, scale).length(),
      ).toBeCloseTo(1, 9);
      expect(
        positionPoint({ ...position, altitude: -1200 }, scale).length(),
      ).toBeCloseTo(1, 9);
    }
  });

  test("the globe's fast path puts a live aircraft on the ground at radius 1", () => {
    const source = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", () =>
        Promise.reject(new Error("unused")),
      ),
    });
    // On the ground at Denver's height, with an altitude in the report.
    const body = structuredClone(full);
    const i = body.upd.id.indexOf(GROUND);
    body.upd.alt[i] = 1655;
    source.onPoll({
      kind: "data",
      body,
      sentS: body.server_time,
      receivedS: body.server_time,
    });
    const flight = source.flights().find((f) => f.icao24 === GROUND)!;
    const t = body.upd.t[i];
    source.fleetFrame(t);
    const p = flight.position(t + 1);
    expect(p.surface).toBe(1);
    expect(p.altitude).toBe(Math.round(1655 / 0.3048));

    const jets = new GlobeJets();
    jets.convert([flight], undefined, t + 1, 60, source.fleetFrame(t + 1));
    const camera = new PerspectiveCamera(42, 1.6, 0.001, 100);
    camera.position.copy(earthPoint([p.lon, p.lat]).multiplyScalar(2));
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const fleet = createFleet(1);
    expect(jets.place(fleet, camera, 800)).toBe(1);
    const m = fleet.mesh.instanceMatrix.array;
    expect(new Vector3(m[12], m[13], m[14]).length()).toBeCloseTo(1, 6);
  });
});

describe("the ground label", () => {
  test("says taxiing only for a plausible, current taxi speed", () => {
    expect(groundLabel({ speed: 15 })).toBe("Taxiing");
    expect(groundLabel({ speed: 0 })).toBe("Ground");
    expect(groundLabel({ speed: 2 })).toBe("Ground");
    expect(groundLabel({ speed: 110 })).toBe("Ground"); // on the runway
    expect(groundLabel({})).toBe("Ground");
    expect(groundLabel({ speed: 15, stale: true })).toBe("Ground");
  });

  test("replaces the altitude in the map and globe labels", () => {
    const p = { altitude: 364, surface: 1, speed: 12 };
    expect(feetTag(p)).toBe("Taxiing");
    expect(mapLabel("DLH4AB", { ...p, speed: 0 })).toBe("DLH4AB · Ground");
    expect(levelTag({ ...p, altitudeKnown: false })).toBe("GND");
    expect(feetTag({ altitude: 364 })).toBe("364 ft");
  });
});
