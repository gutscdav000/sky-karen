// Thinning: draw at most about one aircraft per screen cell, so dense traffic
// stays legible. The cell grid is fixed to the screen, so a moving camera
// moves aircraft across cell borders. Two rules keep the markers from
// flickering while it moves: `StickyCells` lets last frame's aircraft claim
// cells first, and `ScreenCells` lets them keep a quarter of a cell.

/** A set of integer keys that empties in O(1) and does not allocate once grown. */
export class CellSet {
  private keys = new Int32Array(0);
  private marks = new Uint32Array(0);
  private mark = 0;
  private shift = 32;

  /** Empty the set and make room for `n` keys. */
  reset(n: number): void {
    let bits = 6;
    while (1 << bits < 2 * n) bits++;
    if (1 << bits > this.keys.length) {
      this.keys = new Int32Array(1 << bits);
      this.marks = new Uint32Array(1 << bits);
      this.shift = 32 - bits;
      this.mark = 0;
    }
    if (++this.mark === 0xffffffff) {
      this.marks.fill(0);
      this.mark = 1;
    }
  }

  /** Add an int32 key; false when it was already in the set. */
  add(key: number): boolean {
    const mask = this.keys.length - 1;
    // Fibonacci hashing: the high bits of the product spread nearby cells.
    let h = Math.imul(key, 0x9e3779b1) >>> this.shift;
    while (this.marks[h] === this.mark) {
      if (this.keys[h] === key) return false;
      h = (h + 1) & mask;
    }
    this.marks[h] = this.mark;
    this.keys[h] = key;
    return true;
  }
}

/**
 * One aircraft per screen cell, with hysteresis. A new aircraft needs its
 * whole cell free. An aircraft shown last frame needs only the quarter of the
 * cell it is in, so two shown aircraft that a moving cell border brings into
 * one cell both stay. That keeps up to four per cell after motion.
 */
export class ScreenCells {
  private readonly whole = new CellSet();
  private readonly quarter = new CellSet();

  /** Empty both grids and make room for `n` aircraft. */
  reset(n: number): void {
    this.whole.reset(n);
    this.quarter.reset(n);
  }

  /**
   * Claim the cell of screen point (x, y), with cells `size` pixels wide.
   * `kept`: the aircraft was shown last frame. False when the cell is taken.
   */
  claim(x: number, y: number, size: number, kept: boolean): boolean {
    const whole = Math.floor(x / size) + 65536 * Math.floor(y / size);
    const quarter =
      Math.floor((2 * x) / size) + 65536 * Math.floor((2 * y) / size);
    if (kept) {
      if (!this.quarter.add(quarter)) return false;
      this.whole.add(whole);
      return true;
    }
    if (!this.whole.add(whole)) return false;
    // A free whole cell holds no aircraft, so its quarters are free too.
    this.quarter.add(quarter);
    return true;
  }
}

/**
 * Draw order for thinning. If every frame kept the first aircraft
 * of a cell in list order, a moving cell border would swap which aircraft a
 * crowded cell shows. Aircraft shown last frame claim their cells first.
 */
export class StickyCells<T> {
  /** The frame each item was last shown in. */
  private readonly seen = new Map<T, number>();
  private frame = 0;
  private shownLast = 0;
  private shownNow = 0;
  private order = new Int32Array(0);
  private keptCount = 0;

  /** How many leading entries of the last `begin`'s order to treat as shown
   * last frame: `first`, when present, and last frame's items. */
  get kept(): number {
    return this.keptCount;
  }

  /** How many items are remembered: last frame's, plus some not yet forgotten. */
  get remembered(): number {
    return this.seen.size;
  }

  /**
   * Start a frame. Returns indices into the first `n` items of `list`: `first`
   * (when present), then the items shown last frame, then the rest, each
   * group in list order. Valid until the next `begin`.
   */
  begin(list: readonly T[], n = list.length, first?: T): Int32Array {
    const prev = this.frame++;
    this.shownLast = this.shownNow;
    this.shownNow = 0;
    // Forget items that left the screen, now and then, so the map stays small.
    if (this.seen.size > 2 * this.shownLast + 64)
      for (const [item, frame] of this.seen)
        if (frame < prev) this.seen.delete(item);
    if (this.order.length < n) this.order = new Int32Array(n * 2);
    const { order, seen } = this;
    let k = 0;
    for (let i = 0; i < n; i++) if (list[i] === first) order[k++] = i;
    for (let i = 0; i < n; i++)
      if (list[i] !== first && seen.get(list[i]) === prev) order[k++] = i;
    this.keptCount = k;
    for (let i = 0; i < n; i++)
      if (list[i] !== first && seen.get(list[i]) !== prev) order[k++] = i;
    return order;
  }

  /** Record that `item` is drawn this frame. */
  show(item: T): void {
    this.seen.set(item, this.frame);
    this.shownNow++;
  }
}
