import { expect, test } from "vitest";
import { LAB_DEFAULTS, parseLabParams } from "../lab/params.ts";

test("lab URL parameters map to MotionConfig fields and aliases", () => {
  const { lab, config, unknown } = parseLabParams(
    "?sample=65&delay=70&margin=4&drMax=30&decay=2&fadeInS=1&jitter=3&bogus=1",
  );
  expect(lab).toEqual({ ...LAB_DEFAULTS, sample: 65, jitter: 3 });
  expect(config.nextPollS).toBe(65);
  expect(config.delayS).toBe(70);
  expect(config.marginS).toBe(4);
  expect(config.drMaxS).toBe(30);
  expect(config.errorDecayS).toBe(2);
  expect(config.fadeInS).toBe(1);
  expect(unknown).toEqual(["bogus"]);
});

test("sample sets nextPollS unless it is given; invalid values throw", () => {
  expect(parseLabParams("?sample=10").config.nextPollS).toBe(10);
  expect(parseLabParams("?sample=10&nextPollS=30").config.nextPollS).toBe(30);
  expect(parseLabParams("").config.delayS).toBeNull();
  expect(() => parseLabParams("?decay=abc")).toThrow(/decay/);
  expect(() => parseLabParams("?drMax=-5")).toThrow(/drMaxS/);
});

test("chase selects the chase view flight; chase damping takes MotionConfig aliases", () => {
  const { lab, config } = parseLabParams("?chase=1&chaseAlt=5&chaseHeading=1");
  expect(lab.chase).toBe(1);
  expect(config.chaseAltS).toBe(5);
  expect(config.chaseHeadingS).toBe(1);
});
