// Which box a live source asks the server for. The box is the view plus a
// margin, so a short pan stays inside the data already loaded. It changes
// only when the view leaves it or becomes much smaller than it. Pure: no I/O.
import type { BBox } from "../../domain/source.ts";

/** The margin on each side, as a fraction of the view's span. */
export const PAD_FRACTION = 0.2;
/** The smallest margin on each side, degrees. */
export const MIN_PAD_DEG = 0.1;
/**
 * The largest area, in square degrees, that the server's governor still
 * treats as a 1-credit focus box (25), less a margin for the two-decimal
 * `bbox` format. A view that fits keeps a padded box that fits, so the
 * padding never turns the server's focus lane off for that viewer.
 */
export const FOCUS_AREA_SQ_DEG = 24;
/**
 * The smallest span of a request box on each axis, degrees. The `bbox`
 * format has two decimals, and two edges more than 0.01° apart never round
 * to the same value; the server rejects a box whose edges are equal (B-3).
 */
export const MIN_SPAN_DEG = 0.02;
/** Ask for a tighter box once the padded view is this many times smaller. */
export const SHRINK_RATIO = 2;

const WORLD_AREA_SQ_DEG = 360 * 180;

export function areaSqDeg(b: BBox | null): number {
  return b ? (b[2] - b[0]) * (b[3] - b[1]) : WORLD_AREA_SQ_DEG;
}

/** Whether `inner` lies inside `outer`; a null box is the whole world. */
export function contains(outer: BBox | null, inner: BBox | null): boolean {
  if (outer === null) return true;
  if (inner === null) return false;
  return (
    inner[0] >= outer[0] &&
    inner[1] >= outer[1] &&
    inner[2] <= outer[2] &&
    inner[3] <= outer[3]
  );
}

function grow(b: BBox, padLon: number, padLat: number): BBox {
  return [
    Math.max(-180, b[0] - padLon),
    Math.max(-90, b[1] - padLat),
    Math.min(180, b[2] + padLon),
    Math.min(90, b[3] + padLat),
  ];
}

/**
 * The range lo..hi, widened around its centre to `MIN_SPAN_DEG` if it is
 * narrower, and moved to stay within ±limit.
 */
function atLeastMinSpan(lo: number, hi: number, limit: number) {
  const missing = MIN_SPAN_DEG - (hi - lo);
  if (missing <= 0) return [lo, hi] as const;
  const from = Math.max(
    -limit,
    Math.min(lo - missing / 2, limit - MIN_SPAN_DEG),
  );
  return [from, Math.min(limit, from + MIN_SPAN_DEG)] as const;
}

/**
 * The view with a margin on each side, cut at the poles and the
 * antimeridian. If the view fits the focus area, the margin shrinks so the
 * result fits it too. Each span is at least `MIN_SPAN_DEG`.
 */
export function padBox(view: BBox): BBox {
  const b = padToFocus(view);
  const [w, e] = atLeastMinSpan(b[0], b[2], 180);
  const [s, n] = atLeastMinSpan(b[1], b[3], 90);
  return w === b[0] && e === b[2] && s === b[1] && n === b[3]
    ? b
    : [w, s, e, n];
}

function padToFocus(view: BBox): BBox {
  const lonSpan = view[2] - view[0];
  const latSpan = view[3] - view[1];
  const padded = grow(
    view,
    Math.max(MIN_PAD_DEG, lonSpan * PAD_FRACTION),
    Math.max(MIN_PAD_DEG, latSpan * PAD_FRACTION),
  );
  if (
    areaSqDeg(view) > FOCUS_AREA_SQ_DEG ||
    areaSqDeg(padded) <= FOCUS_AREA_SQ_DEG
  )
    return padded;
  // Grow both spans by the same factor k: (lon·k)(lat·k) = focus area.
  const k = Math.sqrt(FOCUS_AREA_SQ_DEG / areaSqDeg(view));
  return grow(view, (lonSpan * (k - 1)) / 2, (latSpan * (k - 1)) / 2);
}

/**
 * The box to request for `view` when `requested` is the box asked for so
 * far. Returns `requested` itself (the same object) while it still serves:
 * the view lies inside it and is not much smaller. Otherwise returns the
 * padded view, or null for the whole world.
 */
export function nextRequestBox(
  requested: BBox | null,
  view: BBox | null,
): BBox | null {
  if (view === null) return null;
  const target = padBox(view);
  // A box padded from a view above the focus area is about twice the focus
  // area or more, so this rule also hands a view that has shrunk into the
  // focus area a box that fits it.
  const tooBig = areaSqDeg(target) * SHRINK_RATIO < areaSqDeg(requested);
  return contains(requested, view) && !tooBig ? requested : target;
}
