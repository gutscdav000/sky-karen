// URL parameters of the smoothing lab. Pure, so it is unit-tested. The
// MotionConfig part uses the same parser as the live app (src/motion/params.ts).
import { motionConfig, type MotionConfig } from "../src/motion/index.ts";
import {
  MOTION_ALIASES,
  parseMotionOverrides,
  urlNumber,
} from "../src/motion/params.ts";

/** Short names for the most used MotionConfig fields. Any full field name works too. */
export const ALIASES = MOTION_ALIASES;

export interface LabParams {
  /** Seconds between simulated polls. Also sets `nextPollS` unless that is given. */
  sample: number;
  /** Polls happen up to this many seconds early or late. */
  jitter: number;
  /** Each poll reports a position up to this many seconds old (whole seconds, like OpenSky). */
  age: number;
  /** Position noise, metres (1 sigma). */
  noise: number;
  /** Probability that a poll is lost. */
  dropout: number;
  /** Network latency, seconds. */
  latency: number;
  /** Client clock minus server clock, seconds. */
  skew: number;
  /** Simulation speed multiplier. */
  speed: number;
  /** Random seed. */
  seed: number;
  /** Metres per pixel in the panels. */
  scale: number;
  /** The flight (panel index from 0) that the chase view panel follows. */
  chase: number;
}

export const LAB_DEFAULTS: LabParams = {
  sample: 30,
  jitter: 1,
  age: 3,
  noise: 0,
  dropout: 0,
  latency: 0.5,
  skew: 0,
  speed: 1,
  seed: 1,
  scale: 40,
  chase: 3,
};

export function parseLabParams(search: string): {
  lab: LabParams;
  config: MotionConfig;
  unknown: string[];
} {
  const q = new URLSearchParams(search);
  const lab = { ...LAB_DEFAULTS };
  const labKeys = Object.keys(LAB_DEFAULTS);
  for (const [name, raw] of q) {
    if (!labKeys.includes(name)) continue;
    const value = urlNumber(name, raw);
    if (value === null) throw new RangeError(`?${name} must be a number`);
    lab[name as keyof LabParams] = value;
  }
  const { overrides, unknown } = parseMotionOverrides(q, labKeys);
  if (overrides.nextPollS === undefined) overrides.nextPollS = lab.sample;
  return { lab, config: motionConfig(overrides), unknown };
}
