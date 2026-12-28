// Aircraft labels: their text, and on compact screens which aircraft on the
// local map show their data tag, and on which side. On a phone, dense traffic
// would bury the map under overlapping text, so a tag shows only where it
// covers no other tag and no other aircraft. Zooming in makes room for more.
import type { Position } from "../../domain/flight.ts";
import { groundLabel } from "../../domain/ground.ts";
import { flightLevel } from "../../features/flight-details/format.ts";

type Altitude = Pick<
  Position,
  "altitude" | "altitudeKnown" | "surface" | "speed" | "phase"
>;
const known = (position: Altitude) => position.altitudeKnown !== false;
const grounded = (position: Altitude) => position.surface === 1;

/** The globe's label: the flight level, `GND`, or empty for an unknown altitude. */
export function levelTag(position: Altitude): string {
  if (grounded(position)) return "GND";
  return known(position) ? flightLevel(position.altitude) : "";
}

/**
 * The altitude part of a local map label, in feet; empty when unknown. On the
 * ground, whether the aircraft taxies.
 */
export function feetTag(position: Altitude): string {
  if (grounded(position))
    return groundLabel({
      speed: position.speed,
      stale: position.phase === "stale",
    });
  return known(position) ? position.altitude + " ft" : "";
}

/** The local map's one-line label: the callsign, and the altitude if known. */
export function mapLabel(callsign: string, position: Altitude): string {
  const feet = feetTag(position);
  return feet ? callsign + " · " + feet : callsign;
}

/** An aircraft on screen this frame, in CSS pixels. */
export interface LabelItem {
  id: string;
  x: number;
  y: number;
  /** Half the size of its icon. */
  half: number;
  /** The size of its tag. */
  width: number;
  height: number;
}

/** Where a tag goes: its left and top edges. */
export interface LabelSpot {
  index: number;
  left: number;
  top: number;
}

/** Space between an icon and its tag. */
const GAP = 3;
/** Free space a tag needs around it to appear. One that shows needs none. */
export const LABEL_CLEARANCE = 8;
/** The part of an icon's square a tag must not cover: the corners are empty. */
const ICON_CORE = 0.75;

type Box = [left: number, top: number, right: number, bottom: number];
const overlap = (a: Box, b: Box, by: number) =>
  a[0] < b[2] + by && b[0] < a[2] + by && a[1] < b[3] + by && b[1] < a[3] + by;

/**
 * Places the tags of each frame. It remembers the last frame: a shown tag goes
 * first, keeps its side and needs less space than a new one, so tags do not
 * flicker while the aircraft and the camera move.
 */
export class LabelPlacer {
  /** The side of each tag shown in the last frame: 1 right, -1 left. */
  private sides = new Map<string, 1 | -1>();

  /** `items` in a stable order. The one at `selected` always gets its tag. */
  place(
    items: readonly LabelItem[],
    selected: number,
    screenWidth: number,
  ): LabelSpot[] {
    const icons = items.map(({ x, y, half }): Box => {
      const r = half * ICON_CORE;
      return [x - r, y - r, x + r, y + r];
    });
    const tags: Box[] = [];
    const spots: LabelSpot[] = [];
    const sides = new Map<string, 1 | -1>();
    const add = (index: number) => {
      const { id, x, y, half, width, height } = items[index];
      const before = this.sides.get(id);
      const at = (side: 1 | -1): Box => {
        const left = side > 0 ? x + half + GAP : x - half - GAP - width;
        return [left, y - height / 2, left + width, y + height / 2];
      };
      const onScreen = (b: Box) => b[0] >= 0 && b[2] <= screenWidth;
      const free = (b: Box, by: number) =>
        onScreen(b) &&
        !tags.some((t) => overlap(b, t, by)) &&
        !icons.some((icon, i) => i !== index && overlap(b, icon, by / 2));
      const first = before ?? 1;
      const other = first > 0 ? -1 : 1;
      let side: 1 | -1 | undefined;
      if (free(at(first), before ? 0 : LABEL_CLEARANCE)) side = first;
      else if (free(at(other), LABEL_CLEARANCE)) side = other;
      else if (index === selected) side = onScreen(at(first)) ? first : other;
      if (!side) return;
      const box = at(side);
      tags.push(box);
      sides.set(id, side);
      spots.push({ index, left: box[0], top: box[1] });
    };
    if (selected >= 0) add(selected);
    for (const shown of [true, false])
      items.forEach((item, i) => {
        if (i !== selected && this.sides.has(item.id) === shown) add(i);
      });
    this.sides = sides;
    return spots;
  }
}
