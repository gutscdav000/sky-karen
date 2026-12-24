/**
 * Shareable links (F-19): the selected aircraft, flight mode and the camera
 * in the page URL. `sel` is the aircraft's ICAO address, `mode=flight` its
 * flight history, and `cam` either `chase` or the orbit camera as
 * `lon,lat,range,tilt` (degrees, globe radii, degrees).
 */

/** The orbit camera, in degrees; `range` is the distance above the globe in globe radii. */
export interface CameraView {
  lon: number;
  lat: number;
  range: number;
  tilt: number;
}
/** What a shared link restores. Every field is optional. */
export interface ShareView {
  /** ICAO 24-bit address of the selected aircraft. */
  sel?: string;
  /** Flight mode (the selected aircraft's history). */
  flight?: boolean;
  /** The chase camera behind the selected aircraft. */
  chase?: boolean;
  /** The orbit camera; not with chase. */
  camera?: CameraView;
}

const PARAMS = ["sel", "mode", "cam"] as const;

function readCamera(value: string | null): CameraView | undefined {
  const parts = value?.split(",").map(Number);
  if (parts?.length !== 4 || !parts.every(Number.isFinite)) return undefined;
  const [lon, lat, range, tilt] = parts;
  if (Math.abs(lat) > 90 || range <= 0 || range > 10) return undefined;
  if (tilt < 0 || tilt > 70) return undefined;
  return { lon, lat, range, tilt };
}

/** The shared view in a query string. Values that are not valid are left out. */
export function readShare(search: string | URLSearchParams): ShareView {
  const q = typeof search === "string" ? new URLSearchParams(search) : search;
  const view: ShareView = {};
  const sel = q.get("sel")?.toLowerCase();
  if (sel && /^[0-9a-f]{6}$/.test(sel)) {
    view.sel = sel;
    if (q.get("mode") === "flight") view.flight = true;
  }
  const cam = q.get("cam");
  // Chase follows the selected aircraft: without one there is nothing to chase.
  if (cam === "chase") {
    if (view.sel) view.chase = true;
  } else {
    const camera = readCamera(cam);
    if (camera) view.camera = camera;
  }
  return view;
}

const fixed = (n: number, digits: number) => String(+n.toFixed(digits));

/** `href` with the shared view in its query; other parameters stay. */
export function shareUrl(href: string, view: ShareView): string {
  const url = new URL(href);
  for (const name of PARAMS) url.searchParams.delete(name);
  if (view.sel) {
    url.searchParams.set("sel", view.sel);
    if (view.flight) url.searchParams.set("mode", "flight");
  }
  if (view.chase) url.searchParams.set("cam", "chase");
  else if (view.camera) {
    const { lon, lat, range, tilt } = view.camera;
    url.searchParams.set(
      "cam",
      [
        fixed(lon, 5),
        fixed(lat, 5),
        String(+range.toPrecision(4)),
        String(Math.round(tilt)),
      ].join(","),
    );
  }
  return url.toString();
}

/** Where a ShareLink reads and writes the page URL: `location` and `history` in the app. */
export interface UrlTarget {
  href(): string;
  /** Replace the current history entry: never a new one. */
  replace(url: string): void;
}

/**
 * Keeps the page URL in step with the view. The view moves every frame, so it
 * is read at most once per interval, and the URL only ever replaces the
 * current history entry: back and forward are not flooded with entries.
 */
export class ShareLink {
  private last = -Infinity;
  constructor(
    private target: UrlTarget,
    private intervalMs = 1000,
  ) {}
  /** Called every frame with the frame time in milliseconds. */
  sync(now: number, view: () => ShareView) {
    if (now - this.last < this.intervalMs) return;
    this.last = now;
    const href = this.target.href();
    const next = shareUrl(href, view());
    if (next !== href) this.target.replace(next);
  }
}

/** The page's own URL, written with history.replaceState. */
export const pageUrl: UrlTarget = {
  href: () => location.href,
  replace: (url) => history.replaceState(history.state, "", url),
};
