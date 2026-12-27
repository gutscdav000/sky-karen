// The rule of `npm run bench:stats`: did the frame interval get longer? Pure.

/** A change below both limits is noise: milliseconds, and part of the base. */
const NOISE_MS = 2;
const NOISE_SHARE = 0.1;

/**
 * Compares the frame interval (`{ p50, p95 }`, ms) per fleet size. Returns a
 * text per regression; an empty list is a pass. A missing number is no pass.
 * @param {Map<number, { p50?: number, p95?: number }>} base
 * @param {Map<number, { p50?: number, p95?: number }>} candidate
 * @returns {string[]}
 */
export function frameTimeRegressions(base, candidate) {
  if (!base.size) return ["the base has no measurements"];
  const out = [];
  for (const [fleet, a] of base)
    for (const q of /** @type {const} */ (["p50", "p95"])) {
      const from = a[q] ?? NaN;
      const to = candidate.get(fleet)?.[q] ?? NaN;
      const limit = from + Math.max(NOISE_MS, from * NOISE_SHARE);
      // Not `to > limit`: that lets NaN pass.
      if (!(to <= limit))
        out.push(
          `${fleet} aircraft, ${q}: ${from.toFixed(1)} ms → ${to.toFixed(1)} ms (limit ${limit.toFixed(1)} ms)`,
        );
    }
  return out;
}
