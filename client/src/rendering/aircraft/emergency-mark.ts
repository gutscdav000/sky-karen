// The mark of an aircraft with an emergency squawk (F-22) on the 2D overlay:
// a ring around its jet, the same on the globe and the local map.
import { EMERGENCY_COLOR } from "../../domain/emergency.ts";
import type { Flight } from "../../domain/flight.ts";

/** The callsign, followed by the emergency code if it has one. */
export function markedCallsign(f: Flight): string {
  return f.emergency ? `${f.callsign} ${f.emergency}` : f.callsign;
}

export function drawEmergencyRing(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
) {
  ctx.save();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  // A dark casing keeps the ring visible over any map.
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#081424";
  ctx.stroke();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = EMERGENCY_COLOR;
  ctx.stroke();
  ctx.restore();
}
