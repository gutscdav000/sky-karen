// URL parameters that override MotionConfig. The smoothing lab and the live app
// share this parser, so `?delay=65&margin=5&drMax=60&decay=1.5` means the same
// thing on both pages. Pure, so it is unit-tested.
import { MOTION_CONFIG_KEYS, type MotionConfig } from "./config.ts";

/** Short names for the most used MotionConfig fields. Any full field name works too. */
export const MOTION_ALIASES: Readonly<Record<string, keyof MotionConfig>> = {
  delay: "delayS",
  margin: "marginS",
  drMax: "drMaxS",
  decay: "errorDecayS",
  altDecay: "altErrorDecayS",
  crossfade: "crossfadeKm",
  fadeIn: "fadeInS",
  chasePos: "chasePosS",
  chaseAlt: "chaseAltS",
  chaseHeading: "chaseHeadingS",
};

/** The MotionConfig field that a URL parameter names, if any. */
export function motionKey(name: string): keyof MotionConfig | undefined {
  return (MOTION_ALIASES[name] ??
    (MOTION_CONFIG_KEYS as string[]).find((k) => k === name)) as
    keyof MotionConfig | undefined;
}

/**
 * The value of one URL parameter: a finite number, or null for `null` and an
 * empty value. Throws a RangeError that names the parameter otherwise.
 */
export function urlNumber(name: string, raw: string): number | null {
  if (raw === "null" || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value))
    throw new RangeError(`?${name} must be a number`);
  return value;
}

/**
 * MotionConfig overrides from a query string. Parameters in `reserved` belong
 * to the caller and are skipped; other parameters that name no MotionConfig
 * field are listed in `unknown`. The result is not validated: pass it to
 * motionConfig(), which throws on an invalid value.
 */
export function parseMotionOverrides(
  search: string | URLSearchParams,
  reserved: readonly string[] = [],
): { overrides: Partial<MotionConfig>; unknown: string[] } {
  const q = typeof search === "string" ? new URLSearchParams(search) : search;
  const overrides: Partial<Record<keyof MotionConfig, number | null>> = {};
  const unknown: string[] = [];
  for (const [name, raw] of q) {
    if (reserved.includes(name)) continue;
    const key = motionKey(name);
    if (!key) {
      unknown.push(name);
      continue;
    }
    overrides[key] = urlNumber(name, raw);
  }
  return { overrides: overrides as Partial<MotionConfig>, unknown };
}
