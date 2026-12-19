/**
 * Every tunable of the motion model. All times are seconds, all speeds m/s.
 * Build one with `motionConfig(overrides)`; it fills in defaults and validates.
 */
export interface MotionConfig {
  /** Expected seconds between server snapshots (`next_poll_s`). Default 30. */
  nextPollS: number;
  /** Safety margin added to `nextPollS` for the draw delay. Default 5. */
  marginS: number;
  /** Draw delay D: aircraft are drawn at `serverNow - D`. `null` means `nextPollS + marginS`. */
  delayS: number | null;
  /** Longest dead reckoning past the last sample; the aircraft is `predicted` meanwhile. Default 60. */
  drMaxS: number;
  /**
   * Longest extrapolation backwards before the first sample, so new aircraft show at once.
   * Default 60. The model never uses less than the draw delay D, so that an aircraft from the
   * newest snapshot shows at once in the slow budget tiers too (D 65 or 125 s).
   */
  backExtrapolateMaxS: number;
  /** Age (draw time minus last sample) at which a `stale` aircraft starts to fade. Default 60. */
  staleFadeStartS: number;
  /** Age at which a stale aircraft has faded out and is removed. Default 120. */
  staleRemoveS: number;
  /** Time constant of the position error offset when a new sample disagrees with the drawn position. Default 1.5. */
  errorDecayS: number;
  /** Time constant of the altitude error offset; longer than `errorDecayS` because altitude is exaggerated. Default 4. */
  altErrorDecayS: number;
  /** Errors above this many kilometres cross-fade instead of sliding. Default 20. */
  crossfadeKm: number;
  /** Duration of a cross-fade. Default 0.4. */
  crossfadeS: number;
  /** Fade-in time for a new aircraft. Default 0.5. */
  fadeInS: number;
  /** Segments longer than this use constant-speed great-circle interpolation instead of Hermite. Default 180. */
  maxHermiteGapS: number;
  /**
   * Share of the reported vertical rate in the altitude end tangents (0..1); the rest is the
   * segment's mean climb rate. Tangents are then limited so altitude never overshoots a sample. Default 0.5.
   */
  altRateWeight: number;
  /** Longest vertical dead reckoning; altitude holds after it. Default 20. */
  altDrMaxS: number;
  /** Samples kept per aircraft. Default 6. */
  bufferSize: number;
  /** Smoothing factor (0..1] of the clock offset estimator per observation. Default 0.2. */
  clockAlpha: number;
  /** A clock observation this many seconds away from the estimate resets it at once. Default 5. */
  clockResetS: number;
  /** Fastest change of the applied clock offset, in seconds per second. Default 0.05. */
  clockMaxSlew: number;
  /**
   * Chase view: time constant of the critically damped follower on the drawn position. The
   * curve velocity is fed forward, so steady flight has no lag; only corrections are smoothed.
   * Default 1.
   */
  chasePosS: number;
  /**
   * Chase view: time constant of the critically damped follower on the drawn altitude, with the
   * vertical rate fed forward as the trend. Longer than `chasePosS`. Default 3.
   */
  chaseAltS: number;
  /** Chase view: time constant of the camera heading behind the aircraft. Default 2. */
  chaseHeadingS: number;
}

export const DEFAULT_MOTION_CONFIG: Readonly<MotionConfig> = Object.freeze({
  nextPollS: 30,
  marginS: 5,
  delayS: null,
  drMaxS: 60,
  backExtrapolateMaxS: 60,
  staleFadeStartS: 60,
  staleRemoveS: 120,
  errorDecayS: 1.5,
  altErrorDecayS: 4,
  crossfadeKm: 20,
  crossfadeS: 0.4,
  fadeInS: 0.5,
  maxHermiteGapS: 180,
  altRateWeight: 0.5,
  altDrMaxS: 20,
  bufferSize: 6,
  clockAlpha: 0.2,
  clockResetS: 5,
  clockMaxSlew: 0.05,
  chasePosS: 1,
  chaseAltS: 3,
  chaseHeadingS: 2,
});

export const MOTION_CONFIG_KEYS = Object.keys(
  DEFAULT_MOTION_CONFIG,
) as (keyof MotionConfig)[];

/** Defaults merged with overrides, validated. Throws on an invalid value. */
export function motionConfig(
  overrides: Partial<MotionConfig> = {},
): MotionConfig {
  const c: MotionConfig = { ...DEFAULT_MOTION_CONFIG, ...overrides };
  for (const key of MOTION_CONFIG_KEYS) {
    const v = c[key];
    if (key === "delayS" && v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new RangeError(
        `MotionConfig.${key} must be a finite number >= 0, got ${v}`,
      );
    }
  }
  const positive: (keyof MotionConfig)[] = [
    "errorDecayS",
    "altErrorDecayS",
    "crossfadeS",
    "fadeInS",
    "bufferSize",
    "clockAlpha",
    "chasePosS",
    "chaseAltS",
    "chaseHeadingS",
  ];
  for (const key of positive) {
    if (!((c[key] as number) > 0))
      throw new RangeError(`MotionConfig.${key} must be > 0`);
  }
  if (c.staleRemoveS <= c.staleFadeStartS) {
    throw new RangeError(
      "MotionConfig.staleRemoveS must be greater than staleFadeStartS",
    );
  }
  if (c.altRateWeight > 1 || c.clockAlpha > 1) {
    throw new RangeError(
      "MotionConfig.altRateWeight and clockAlpha must be <= 1",
    );
  }
  if (c.bufferSize < 2 || !Number.isInteger(c.bufferSize)) {
    throw new RangeError("MotionConfig.bufferSize must be an integer >= 2");
  }
  return c;
}

/** The draw delay D in seconds. */
export function drawDelayS(c: MotionConfig): number {
  return c.delayS ?? c.nextPollS + c.marginS;
}
