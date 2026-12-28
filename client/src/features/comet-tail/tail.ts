// F-20: the comet tail, a fading trail of the last 60 s behind the selected
// live aircraft. It is built only from the positions the scene draws, frame
// by frame: it reads no feed and asks for nothing. Pure: no three.js, no DOM.
import type { AirPoint, Position } from "../../domain/flight.ts";
import { drawnAltitude } from "../../domain/ground.ts";

/** The longest tail, seconds. */
export const TAIL_S = 60;
/** Keep a point at most this often, seconds: bounds memory at any frame rate. */
export const SAMPLE_S = 0.25;
/** A longer step between two frames is a pause (a hidden tab, B-4): break. */
export const MAX_STEP_S = 2;
/** A faster step between two frames is a jump (a data gap ended): break. */
export const MAX_SPEED_MPS = 700;

/** The tail's opacity at the aircraft; it falls to 0 at its oldest point. */
export const TAIL_OPACITY = 0.9;

const METRES_PER_DEG = 111_320;

/** One point of the tail; `t` is the frame time it was drawn at. */
export interface TailPoint extends AirPoint {
  t: number;
}

/** One vertex to draw: `fade` is 1 at the aircraft and 0 at TAIL_S behind it. */
export interface TailVertex extends TailPoint {
  fade: number;
}

/** Ground distance between two points, metres; short steps only. */
function stepMetres(a: AirPoint, b: AirPoint): number {
  let dLon = b.lon - a.lon;
  if (dLon > 180) dLon -= 360;
  else if (dLon < -180) dLon += 360;
  const cos = Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(dLon * cos, b.lat - a.lat) * METRES_PER_DEG;
}

/**
 * The tail of the selected aircraft. Call `record` once per drawn frame with
 * the selected aircraft's address and its drawn position (undefined without
 * a selection); `runs` then gives the lines to draw.
 */
export class CometTail {
  private key: string | undefined;
  /** Sampled points, oldest first; a new run starts after each gap. */
  private sampled: TailPoint[][] = [];
  /** The last drawn position; undefined after a gap. */
  private head: TailPoint | undefined;
  private now = 0;

  clear(): void {
    this.key = undefined;
    this.sampled = [];
    this.head = undefined;
  }

  /**
   * One drawn frame at time t. Only a live aircraft (a position with a
   * motion phase) has a tail; a deselection, another aircraft, an aircraft
   * no longer drawn or a clock that ran back starts again with none.
   */
  record(key: string | undefined, t: number, p: Position | undefined): void {
    if (
      key === undefined ||
      !p ||
      p.phase === undefined ||
      (p.opacity ?? 1) <= 0 ||
      key !== this.key ||
      t < this.now
    ) {
      this.clear();
      if (key === undefined || !p || p.phase === undefined) return;
      if ((p.opacity ?? 1) <= 0) return;
      this.key = key;
    }
    this.now = t;
    this.prune();
    // Signal lost: the aircraft is held in place; whatever comes next is a gap.
    if (p.phase === "stale") {
      this.head = undefined;
      return;
    }
    const point: TailPoint = {
      lon: p.lon,
      lat: p.lat,
      altitude: drawnAltitude(p),
      t,
    };
    const last = this.head;
    const dt = last ? t - last.t : 0;
    const gap =
      !last ||
      dt > MAX_STEP_S ||
      (dt > 0 && stepMetres(last, point) / dt > MAX_SPEED_MPS);
    if (gap) {
      this.sampled.push([point]);
    } else {
      const run = this.sampled[this.sampled.length - 1];
      if (t - run[run.length - 1].t >= SAMPLE_S) run.push(point);
    }
    this.head = point;
  }

  /** Drop what is older than TAIL_S, keeping one point to clip the line at it. */
  private prune() {
    const oldest = this.now - TAIL_S;
    // A run's last point is at most SAMPLE_S behind the head, so a run
    // that ended before `oldest` cannot be the one the head extends.
    while (this.sampled.length) {
      const run = this.sampled[0];
      if (run[run.length - 1].t <= oldest) {
        this.sampled.shift();
        continue;
      }
      let drop = 0;
      while (drop < run.length - 1 && run[drop + 1].t <= oldest) drop++;
      if (drop) run.splice(0, drop);
      break;
    }
  }

  /**
   * The lines to draw, oldest first: runs of two or more vertices, cut
   * at TAIL_S behind the aircraft. The newest run ends at the last drawn
   * position, unless the last frame was after a gap.
   */
  runs(): TailVertex[][] {
    const oldest = this.now - TAIL_S;
    const out: TailVertex[][] = [];
    this.sampled.forEach((run, r) => {
      const points =
        r === this.sampled.length - 1 &&
        this.head &&
        this.head !== run[run.length - 1]
          ? [...run, this.head]
          : run;
      const vertices: TailVertex[] = [];
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (p.t < oldest) {
          const q = points[i + 1];
          if (!q || q.t <= oldest) continue;
          // Clip the oldest segment at exactly TAIL_S behind the aircraft.
          const k = (oldest - p.t) / (q.t - p.t);
          let dLon = q.lon - p.lon;
          if (dLon > 180) dLon -= 360;
          else if (dLon < -180) dLon += 360;
          let lon = p.lon + dLon * k;
          if (lon > 180) lon -= 360;
          else if (lon < -180) lon += 360;
          vertices.push({
            lon,
            lat: p.lat + (q.lat - p.lat) * k,
            altitude: p.altitude + (q.altitude - p.altitude) * k,
            t: oldest,
            fade: 0,
          });
          continue;
        }
        vertices.push({ ...p, fade: 1 - (this.now - p.t) / TAIL_S });
      }
      if (vertices.length >= 2) out.push(vertices);
    });
    return out;
  }
}
