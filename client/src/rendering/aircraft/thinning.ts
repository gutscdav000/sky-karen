// Thinning: which aircraft the globe and the local map draw, so dense traffic
// stays legible. `?thin=` picks the rule (see client/README.md, "Thinning"):
//
// - `cells` (default): at most one aircraft per screen cell, the first in
//   list order. The cell grid is fixed to the screen, so a moving camera
//   swaps which aircraft a crowded cell shows: markers flicker.
// - `rank`: each aircraft has a fixed random rank from its ICAO address. Each
//   tile fixed to the globe shows the aircraft whose rank is below its
//   capacity (RANK_DENSITY times its screen area in cells) over its aircraft
//   count. A pan keeps almost the same set; a zoom adds or drops aircraft in
//   rank order. Spacing is random, so some icons overlap.
// - `freeze`: as `cells`, but while the camera moves, the aircraft shown
//   last frame stay and no others show. When the camera has rested for
//   SETTLE_MS, the cells rule applies again, last frame's aircraft first.

export type ThinMode = "cells" | "rank" | "freeze";

/** The thinning rule that `?thin=` asks for, else `cells`. */
export function thinMode(search: string | URLSearchParams): ThinMode {
  const q = typeof search === "string" ? new URLSearchParams(search) : search;
  const asked = q.get("thin");
  return asked === "rank" || asked === "freeze" ? asked : "cells";
}

/** Milliseconds without camera motion before `freeze` thins again. */
export const SETTLE_MS = 300;

/**
 * Integer keys with a number each. Empties in O(1) and does not allocate
 * once grown.
 */
export class KeyMap {
  private keys = new Int32Array(0);
  private values = new Float64Array(0);
  private marks = new Uint32Array(0);
  private mark = 0;
  private shift = 32;

  /** Empty the map and make room for `n` keys. */
  reset(n: number): void {
    let bits = 6;
    while (1 << bits < 2 * n) bits++;
    if (1 << bits > this.keys.length) {
      this.keys = new Int32Array(1 << bits);
      this.values = new Float64Array(1 << bits);
      this.marks = new Uint32Array(1 << bits);
      this.shift = 32 - bits;
      this.mark = 0;
    }
    if (++this.mark === 0xffffffff) {
      this.marks.fill(0);
      this.mark = 1;
    }
  }

  /** The value of `key`, or NaN when it is not in the map. */
  get(key: number): number {
    const h = this.slot(key);
    return this.marks[h] === this.mark ? this.values[h] : NaN;
  }

  /** Set `key` to `value`. */
  set(key: number, value: number): void {
    const h = this.slot(key);
    this.marks[h] = this.mark;
    this.keys[h] = key;
    this.values[h] = value;
  }

  /** Add `key` with value 1; false when it was already in the map. */
  add(key: number): boolean {
    const h = this.slot(key);
    if (this.marks[h] === this.mark) return false;
    this.marks[h] = this.mark;
    this.keys[h] = key;
    this.values[h] = 1;
    return true;
  }

  /** Add one to the value of `key`, from 0 when absent. */
  count(key: number): void {
    if (!this.add(key)) this.values[this.slot(key)]++;
  }

  private slot(key: number): number {
    const mask = this.keys.length - 1;
    // Fibonacci hashing: the high bits of the product spread nearby cells.
    let h = Math.imul(key, 0x9e3779b1) >>> this.shift;
    while (this.marks[h] === this.mark && this.keys[h] !== key)
      h = (h + 1) & mask;
    return h;
  }
}

/** The key of the screen cell of (x, y), with cells `size` pixels wide. */
export function cellKey(x: number, y: number, size: number): number {
  return Math.floor(x / size) + 65536 * Math.floor(y / size);
}

/** A fixed rank in [0, 1) for an ICAO address: FNV-1a, then mixed. */
export function rankOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++)
    h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  // MurmurHash3's finalizer: FNV alone spreads near-equal strings badly.
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** `rank`: aircraft per screen cell on average, below one to leave gaps. */
export const RANK_DENSITY = 0.5;

/**
 * The tiles for `rank`: two sizes, powers of two in degrees, about four cells
 * on screen between them, and the weight of the larger. Blending the two as
 * the zoom changes means no zoom step swaps tiles all at once.
 */
export function tileLevels(pixelsPerDegree: number, cell: number) {
  const exact = Math.log2((4 * cell) / pixelsPerDegree);
  const level = Math.min(2, Math.max(-6, exact));
  const fine = Math.floor(level);
  return { fine: 2 ** fine, coarse: 2 ** (fine + 1), weight: level - fine };
}

/** The key of the tile of (lon, lat), with tiles `degrees` wide. */
export function tileKey(lon: number, lat: number, degrees: number): number {
  // At 1/64° there are 23,040 columns and 11,520 rows: the key fits 29 bits.
  const column = Math.floor(((((lon + 180) % 360) + 360) % 360) / degrees);
  const row = Math.min(Math.floor((lat + 90) / degrees), 180 / degrees - 1);
  return column + 32768 * row;
}

/** The south-west corner of tile `key`: [lon, lat]. */
export function tileCorner(key: number, degrees: number): [number, number] {
  return [
    (key % 32768) * degrees - 180,
    Math.floor(key / 32768) * degrees - 90,
  ];
}

/**
 * One frame's thinning for a renderer: call `begin` (and for `rank`,
 * `rankTiles`), then `keep` for each aircraft in the returned order, then
 * `show` for each aircraft drawn.
 */
export class Thinning<T extends { icao24: string }> {
  /** Screen cells taken this frame. */
  private readonly cells = new KeyMap();
  /** `rank`: per tile size, aircraft per tile and capacity in aircraft. */
  private readonly counts = [new KeyMap(), new KeyMap()];
  private readonly capacities = [new KeyMap(), new KeyMap()];
  /** `rank`: each item's fine and coarse tile key, by list index. */
  private tiles = new Int32Array(0);
  private weight = 0;
  /** `freeze`: the frame each item was last shown in. */
  private readonly seen = new Map<T, number>();
  private frame = 0;
  private shownLast = 0;
  private shownNow = 0;
  private order = new Int32Array(0);
  /** How many leading entries of the order are `first`: 0 or 1. */
  private leadCount = 0;
  /** How many leading entries are `first` and, for `freeze`, last frame's. */
  private keptCount = 0;
  private camera = new Float64Array(0);
  private movedAt = -Infinity;
  private moving = false;

  constructor(
    readonly mode: ThinMode = "cells",
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** How many items are remembered as shown, for tests. */
  get remembered(): number {
    return this.seen.size;
  }

  /**
   * Start a frame over the first `n` items of `list`. `camera` is any list of
   * numbers that changes when the view does. Returns indices into `list` in
   * the order to try them: `first` (when present), then, for `freeze`, last
   * frame's items, then the rest, each group in list order. Valid until the
   * next `begin`.
   */
  begin(
    list: readonly T[],
    n: number,
    camera: ArrayLike<number>,
    first?: T,
  ): Int32Array {
    this.cells.reset(n);
    if (this.order.length < n) this.order = new Int32Array(n * 2);
    const { order, seen } = this;
    let k = 0;
    for (let i = 0; i < n; i++) if (list[i] === first) order[k++] = i;
    this.leadCount = this.keptCount = k;
    if (this.mode !== "freeze") {
      for (let i = 0; i < n; i++) if (list[i] !== first) order[k++] = i;
      return order;
    }
    this.track(camera);
    const prev = this.frame++;
    this.shownLast = this.shownNow;
    this.shownNow = 0;
    // Forget items that left the screen, now and then, so the map stays small.
    if (seen.size > 2 * this.shownLast + 64)
      for (const [item, frame] of seen) if (frame < prev) seen.delete(item);
    for (let i = 0; i < n; i++)
      if (list[i] !== first && seen.get(list[i]) === prev) order[k++] = i;
    this.keptCount = k;
    for (let i = 0; i < n; i++)
      if (list[i] !== first && seen.get(list[i]) !== prev) order[k++] = i;
    return order;
  }

  /**
   * `rank`: count the first `n` items into tiles, after `begin`. `lonLat`
   * holds each item's longitude and latitude in degrees (NaN: skip it).
   * `area(west, south, degrees)` is a tile's area on screen in square pixels,
   * which tiles hold `cell` pixel cells.
   */
  rankTiles(
    n: number,
    lonLat: Float64Array,
    pixelsPerDegree: number,
    cell: number,
    area: (west: number, south: number, degrees: number) => number,
  ): void {
    const levels = tileLevels(pixelsPerDegree, cell);
    this.weight = levels.weight;
    if (this.tiles.length < 2 * n) this.tiles = new Int32Array(4 * n);
    const { tiles } = this;
    for (let l = 0; l < 2; l++) {
      const degrees = l ? levels.coarse : levels.fine;
      const counts = this.counts[l],
        capacities = this.capacities[l];
      counts.reset(n);
      capacities.reset(n);
      for (let i = 0; i < n; i++) {
        const lon = lonLat[2 * i],
          lat = lonLat[2 * i + 1];
        if (Number.isNaN(lon)) continue;
        const key = (tiles[2 * i + l] = tileKey(lon, lat, degrees));
        if (!counts.add(key)) {
          counts.count(key);
          continue;
        }
        const [west, south] = tileCorner(key, degrees);
        const cells = Math.max(0, area(west, south, degrees)) / (cell * cell);
        capacities.set(key, cells * RANK_DENSITY);
      }
    }
  }

  /**
   * Whether to draw `item`, list index `i`, tried at position `k` of
   * `begin`'s order, at screen point (x, y) with cells `cell` pixels wide.
   */
  keep(k: number, i: number, item: T, x: number, y: number, cell: number) {
    if (k < this.leadCount) {
      this.cells.add(cellKey(x, y, cell));
      return true;
    }
    if (this.mode === "rank") {
      // The share of each tile to show, blended between the two sizes.
      const share = (l: number) => {
        const key = this.tiles[2 * i + l];
        return this.capacities[l].get(key) / this.counts[l].get(key);
      };
      const w = this.weight;
      return rankOf(item.icao24) < (1 - w) * share(0) + w * share(1);
    }
    // `freeze`, while moving: last frame's items stay, and no others show,
    // unless last frame showed none (the first frame, or an empty view).
    if (this.moving && this.shownLast > 0) return k < this.keptCount;
    return this.cells.add(cellKey(x, y, cell));
  }

  /** Record that `item` is drawn this frame. */
  show(item: T): void {
    if (this.mode !== "freeze") return;
    this.seen.set(item, this.frame);
    this.shownNow++;
  }

  /** `freeze`: note camera motion; `moving` holds until it rests a while. */
  private track(camera: ArrayLike<number>): void {
    const t = this.now();
    let changed = this.camera.length !== camera.length;
    if (changed) this.camera = new Float64Array(camera.length);
    for (let i = 0; i < camera.length; i++)
      if (this.camera[i] !== camera[i]) {
        this.camera[i] = camera[i];
        changed = true;
      }
    if (changed) this.movedAt = t;
    this.moving = t - this.movedAt < SETTLE_MS;
  }
}
