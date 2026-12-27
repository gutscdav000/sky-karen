// Shareable links: the view state in the URL hash, so that a copied link
// opens the same aircraft and camera. Only history.replaceState writes it:
// the back and forward buttons never get an entry per camera move.

import type { CameraView } from "../../rendering/camera/orbit.ts";
import {
  readFilters,
  writeFilters,
  type Filters,
} from "../flight-filter/filter.ts";
export type { CameraView };

/** What a link restores. Every field is optional. */
export interface SharedView {
  /** ICAO 24-bit address of the selected aircraft. */
  sel?: string;
  cam?: CameraView;
  /** Chase the selected aircraft. */
  chase?: boolean;
  /** Flight mode for the selected aircraft. */
  flight?: boolean;
  /** Flight mode: the scrubbed time, Unix seconds; absent at the live end. */
  at?: number;
  /** The flight filters (F-23); absent when nothing is filtered. */
  filters?: Filters;
  /** The airport board (F-18) is open for the airport with this code. */
  board?: string;
}

const ICAO = /^[0-9a-f]{6}$/;
const AIRPORT = /^[A-Z0-9]{3,4}$/;
const MAX_LAT = 82;
const MAX_TILT = 70;
const MIN_RANGE = 1e-7;
const MAX_RANGE = 6;

const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));
/** Rounds to `digits` significant digits and drops trailing zeros. */
const sig = (v: number, digits: number) =>
  String(Number(v.toPrecision(digits)));
const fixed = (v: number, digits: number) => String(Number(v.toFixed(digits)));

/** The hash for a view, "" for an empty one. The camera is rounded. */
export function writeView(view: SharedView): string {
  const q = new URLSearchParams();
  if (view.sel) q.set("sel", view.sel);
  if (view.cam) {
    const { lon, lat, range, tilt } = view.cam;
    q.set(
      "cam",
      [
        // About 10 m on the ground.
        fixed(wrapLon(lon), 4),
        fixed(clamp(lat, -MAX_LAT, MAX_LAT), 4),
        sig(clamp(range, MIN_RANGE, MAX_RANGE), 3),
        fixed(clamp(tilt, 0, MAX_TILT), 0),
      ].join(","),
    );
  }
  if (view.chase) q.set("chase", "1");
  if (view.flight) q.set("flight", "1");
  if (view.at !== undefined) q.set("at", fixed(view.at, 0));
  if (view.filters) writeFilters(q, view.filters);
  if (view.board) q.set("board", view.board);
  const s = q.toString().replaceAll("%2C", ",");
  return s ? "#" + s : "";
}

/** The view in a hash. Anything invalid is left out, so old links still open. */
export function readView(hash: string): SharedView {
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  const view: SharedView = {};
  const sel = q.get("sel")?.toLowerCase();
  if (sel && ICAO.test(sel)) view.sel = sel;
  const cam = q.get("cam")?.split(",").map(Number);
  if (cam?.length === 4 && cam.every(Number.isFinite)) {
    const [lon, lat, range, tilt] = cam;
    view.cam = {
      lon: wrapLon(lon),
      lat: clamp(lat, -MAX_LAT, MAX_LAT),
      range: clamp(range, MIN_RANGE, MAX_RANGE),
      tilt: clamp(tilt, 0, MAX_TILT),
    };
  }
  if (q.get("chase") === "1") view.chase = true;
  if (q.get("flight") === "1") view.flight = true;
  const at = Number(q.get("at") ?? NaN);
  if (q.has("at") && Number.isFinite(at) && at > 0) view.at = at;
  const filters = readFilters(q);
  if (filters) view.filters = filters;
  const board = q.get("board")?.toUpperCase();
  if (board && AIRPORT.test(board)) view.board = board;
  return view;
}

/**
 * Keeps the URL hash in step with the view. A change is written once the view
 * has stayed still for `delayMs`, with replaceState: never a history entry.
 */
export class LinkWriter {
  private written: string;
  private latest: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private readonly history: Pick<History, "replaceState"> & {
      readonly state?: unknown;
    },
    private readonly href: () => string,
    private readonly delayMs = 500,
  ) {
    // The hash the page opened with is already written.
    this.written = this.latest = new URL(href()).hash;
  }
  /** The current view. Cheap when nothing changed. */
  update(view: SharedView) {
    const hash = writeView(view);
    if (hash === this.latest && (this.timer || hash === this.written)) return;
    this.latest = hash;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (hash === this.written) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }
  /** Write the latest view now. */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.latest === this.written) return;
    this.written = this.latest;
    this.history.replaceState(this.history.state, "", this.link());
  }
  /** The link to the latest view, at once. */
  link() {
    const url = new URL(this.href());
    url.hash = this.latest;
    return url.href;
  }
  dispose() {
    clearTimeout(this.timer);
  }
}
