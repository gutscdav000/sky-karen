// Merges /api/v1/live responses (full snapshots and deltas) into one current
// state, and converts contract rows into motion samples. Pure: no I/O, no DOM.
import type { LiveColumns, LiveMeta, LiveResponse } from "../../api/types.ts";
import type { MotionSample } from "../../motion/index.ts";

/** One aircraft row of a /live response, read out of the columns. */
export interface LiveRow {
  id: string;
  cs: string | null;
  /** Position time, UTC whole seconds (OpenSky `time_position`). */
  t: number;
  lat: number;
  lon: number;
  /** Metres. */
  alt: number | null;
  /** Metres per second. */
  gs: number | null;
  trk: number | null;
  /** Metres per second. */
  vr: number | null;
  gnd: boolean;
  src: number;
  /** Transponder code, four octal digits, or null if none was reported. */
  sq: string | null;
  /** No position fresher than 60 s: fade it out, do not dead-reckon it. */
  stale: boolean;
}

/** The rows of a columnar block, in order. */
export function readRows(c: LiveColumns): LiveRow[] {
  return c.id.map((id, i) => ({
    id,
    cs: c.cs[i] ?? null,
    t: c.t[i],
    lat: c.lat[i],
    lon: c.lon[i],
    alt: c.alt[i] ?? null,
    gs: c.gs[i] ?? null,
    trk: c.trk[i] ?? null,
    vr: c.vr[i] ?? null,
    gnd: c.gnd[i] === 1,
    src: c.src[i],
    sq: c.sq?.[i] ?? null,
    stale: c.stale[i] === 1,
  }));
}

/**
 * The motion sample of a row. Its time is the position time `t`, not the
 * snapshot time. A stale row gets zero ground speed and vertical rate, so the
 * motion model holds it in place instead of dead-reckoning it, and fades it out
 * as it ages.
 */
export function toSample(row: LiveRow): MotionSample {
  if (row.stale)
    return {
      t: row.t,
      lat: row.lat,
      lon: row.lon,
      alt: row.alt,
      gs: 0,
      trk: row.trk ?? 0,
      vr: 0,
      gnd: row.gnd,
    };
  return {
    t: row.t,
    lat: row.lat,
    lon: row.lon,
    alt: row.alt,
    gs: row.gs,
    trk: row.trk,
    vr: row.vr,
    gnd: row.gnd,
  };
}

/** What one response changed. */
export interface LiveChange {
  full: boolean;
  /** Rows that are new or changed, in response order. */
  upserted: LiveRow[];
  /** Addresses that are gone: the `rm` list, or for a full snapshot every aircraft not in it. */
  removed: string[];
}

/** The current aircraft rows and metadata, kept up to date by apply(). */
export class LiveStore {
  /** The epoch of the last applied response; send it as `since`. */
  epoch: number | null = null;
  readonly rows = new Map<string, LiveRow>();
  readonly meta = new Map<string, LiveMeta>();

  apply(body: LiveResponse): LiveChange {
    const upserted = readRows(body.upd);
    const removed: string[] = [];
    if (body.full) {
      const keep = new Set(body.upd.id);
      for (const id of this.rows.keys()) if (!keep.has(id)) removed.push(id);
      this.rows.clear();
      this.meta.clear();
    } else {
      for (const id of body.rm) {
        if (this.rows.delete(id)) removed.push(id);
        this.meta.delete(id);
      }
    }
    for (const row of upserted) this.rows.set(row.id, row);
    for (const [id, meta] of Object.entries(body.meta))
      if (this.rows.has(id)) this.meta.set(id, meta);
    this.epoch = body.epoch;
    return { full: body.full, upserted, removed };
  }
}
