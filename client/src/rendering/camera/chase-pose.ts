// Where the chase view draws the selected aircraft. Pure: no three.js, no DOM.
import type { ChaseDamping } from "../../domain/source.ts";
import type { Flight, Position } from "../../domain/flight.ts";
import { METRES_PER_FOOT } from "../../domain/earth.ts";
import { drawnAltitude } from "../../domain/ground.ts";
import { ChaseSmoother } from "../../motion/chase.ts";

const KNOTS_PER_MPS = 3600 / 1852;

/** The pose to draw the selected aircraft at, and the camera heading behind it. */
export interface DrawnPose {
  now: Position;
  cameraHeading: number;
  /** True when `now` is the smoothed pose, not `position(t)` itself. */
  smoothed: boolean;
}

/**
 * The pose of the selected aircraft, frame by frame. With `damping` (chase on
 * a live source) the aircraft is smoothed (see ChaseSmoother) and the camera
 * heading lags it. Without it, the pose is `position(t)`.
 *
 * A scrubbed aircraft (flight mode) is never smoothed. The smoother steps in
 * frame time and feeds forward the real speed, but a scrubbed position moves
 * at the playback speed or with the slider: smoothed, it trails its history
 * line by 2 x (speed difference) x chasePosS, about 27 km at 60x.
 */
export class ChasePoser {
  private smoother: ChaseSmoother | undefined;
  private smoothedFor: Flight["icao24"] | undefined;
  private smoothedAt = 0;

  /** Forget the smoothed pose: the next smoothed frame starts at its target. */
  reset(): void {
    this.smoother?.reset();
  }

  /** The pose of f at frame time t (seconds, the source's clock). */
  pose(f: Flight, t: number, damping: ChaseDamping | undefined): DrawnPose {
    const now = f.position(t);
    if (!damping || f.scrubbed) {
      this.smoothedFor = undefined;
      return { now, cameraHeading: now.heading, smoothed: false };
    }
    this.smoother ??= new ChaseSmoother(damping);
    this.smoother.configure(damping);
    if (this.smoothedFor !== f.icao24) {
      this.smoother.reset();
      this.smoothedFor = f.icao24;
    }
    const pose = this.smoother.step(
      {
        lat: now.lat,
        lon: now.lon,
        // Smoothed as drawn, so a landing ends on the surface.
        alt: drawnAltitude(now) * METRES_PER_FOOT,
        speed: (now.speed ?? 0) / KNOTS_PER_MPS,
        heading: now.heading,
        vr: ((now.verticalRate ?? 0) * METRES_PER_FOOT) / 60,
        stale: now.phase === "stale",
      },
      t - this.smoothedAt,
    );
    this.smoothedAt = t;
    return {
      now: {
        ...now,
        lat: pose.lat,
        lon: pose.lon,
        // The smoothed pose moved off the model's unit vector.
        unit: undefined,
        altitude: pose.alt / METRES_PER_FOOT,
        // `altitude` is the drawn height already.
        surface: undefined,
        heading: pose.heading,
      },
      cameraHeading: pose.cameraHeading,
      smoothed: true,
    };
  }
}
