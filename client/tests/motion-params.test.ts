import { expect, test } from "vitest";
import { parseMotionOverrides } from "../src/motion/params.ts";
import { motionFromUrl } from "../src/data/select.ts";
import { parseLabParams } from "../lab/params.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { sourceFor } from "../src/data/select.ts";

const query = "?delay=65&margin=5&drMax=60&decay=1.5&staleRemoveS=90";

test("the live app reads the same MotionConfig parameters as the lab", () => {
  const live = motionFromUrl(
    new URLSearchParams(`${query}&source=live&style=orbit`),
  );
  const lab = parseLabParams(query).config;
  expect(live).toEqual({
    delayS: 65,
    marginS: 5,
    drMaxS: 60,
    errorDecayS: 1.5,
    staleRemoveS: 90,
  });
  for (const [key, value] of Object.entries(live))
    expect(lab[key as keyof typeof lab]).toBe(value);
  // The end-to-end probe flag is an app parameter, not a motion override.
  expect(
    motionFromUrl(new URLSearchParams("?source=live&probe&delay=8")),
  ).toEqual({ delayS: 8 });
  expect(parseMotionOverrides("?delay=null").overrides).toEqual({
    delayS: null,
  });
});

test("invalid motion parameters fall back to the defaults", () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    expect(motionFromUrl(new URLSearchParams("?drMax=-1"))).toEqual({});
    expect(motionFromUrl(new URLSearchParams("?decay=abc"))).toEqual({});
  } finally {
    console.warn = warn;
  }
});

test("?source picks the source", () => {
  expect(sourceFor("").label).toBe("Simulation");
  expect(sourceFor("?source=stub-live").label).toBe("Dev stub · live");
  const live = sourceFor("?source=live&delay=65");
  expect(live).toBeInstanceOf(LiveSource);
  expect(live.renderDelayS?.()).toBe(65);
  expect(sourceFor("?source=mock-live")).toBeInstanceOf(LiveSource);
});
