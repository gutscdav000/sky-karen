// URL parameters of the smoothing lab. Pure, so it is unit-tested.
import {
  MOTION_CONFIG_KEYS,
  motionConfig,
  type MotionConfig,
} from "../src/motion/index.ts";

/** Short names for the most used MotionConfig fields. Any full field name works too. */
export const ALIASES: Record<string, keyof MotionConfig> = {
  delay: "delayS",
  margin: "marginS",
  drMax: "drMaxS",
  decay: "errorDecayS",
  altDecay: "altErrorDecayS",
  crossfade: "crossfadeKm",
  fadeIn: "fadeInS",
};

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
};

export function parseLabParams(search: string): {
  lab: LabParams;
  config: MotionConfig;
  unknown: string[];
} {
  const q = new URLSearchParams(search);
  const lab = { ...LAB_DEFAULTS };
  const overrides: Partial<Record<keyof MotionConfig, number | null>> = {};
  const unknown: string[] = [];
  for (const [rawKey, rawValue] of q) {
    const value =
      rawValue === "null" || rawValue === "" ? null : Number(rawValue);
    if (rawKey in lab) {
      if (value === null || !Number.isFinite(value))
        throw new RangeError(`?${rawKey} must be a number`);
      lab[rawKey as keyof LabParams] = value;
      continue;
    }
    const key =
      ALIASES[rawKey] ??
      (MOTION_CONFIG_KEYS as string[]).find((k) => k === rawKey);
    if (!key) {
      unknown.push(rawKey);
      continue;
    }
    if (value !== null && !Number.isFinite(value))
      throw new RangeError(`?${rawKey} must be a number`);
    overrides[key] = value;
  }
  if (overrides.nextPollS === undefined) overrides.nextPollS = lab.sample;
  return {
    lab,
    config: motionConfig(overrides as Partial<MotionConfig>),
    unknown,
  };
}
