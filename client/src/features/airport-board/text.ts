// Text for the airport board. Pure.
import type { BBox, FeedState } from "../../domain/source.ts";
import { feedBadge } from "../playback/feed.ts";
import {
  NEAR_M,
  type Board,
  type BoardRow,
  type BoardTime,
  type DepartureRow,
} from "./board.ts";

/** `14:32 UTC`, to the nearest minute. */
const utc = (atS: number) =>
  `${new Date(Math.round(atS / 60) * 60_000).toISOString().slice(11, 16)} UTC`;

/** `about 1 h 05 min` */
function span(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 1) return "under 1 min";
  if (min < 60) return `about ${min} min`;
  return `about ${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

/** Always worded as an estimate: no schedule and no airline gave this time. */
export function etaText(eta: BoardTime | undefined, nowS: number) {
  return eta
    ? { at: `est. ${utc(eta.atS)}`, in: `in ${span(eta.atS - nowS)}` }
    : { at: "ETA unknown", in: "" };
}

/** When the departure was seen, which is after the takeoff. */
export function seenText({ atS, basis }: DepartureRow["seen"]) {
  return {
    at: `seen ${utc(atS)}`,
    how: basis === "ground-to-air" ? "Left the ground" : "Climbing out",
  };
}

export function otherText(other: BoardRow["other"]): string {
  if (!other) return "airport unknown";
  return other.city === other.code ? other.code : `${other.code} ${other.city}`;
}

/** What the lists cannot show, from their own counts. */
export function coverageText({ coverage }: Board): string[] {
  const { near, nearWithoutRoute, unobservedDepartures: unseen } = coverage;
  const text = [];
  if (nearWithoutRoute)
    text.push(
      `Incomplete: ${nearWithoutRoute} of ${near} aircraft in the air within ${NEAR_M / 1000} km have no known route. Some may be arriving here.`,
    );
  if (unseen)
    text.push(
      `${unseen} more in the air ${unseen === 1 ? "has" : "have"} a route from here, but the takeoff was not seen.`,
    );
  return text;
}

/** What makes the whole board incomplete or old. */
export function boardNotes(s: {
  feed: FeedState | undefined;
  /** The loaded area: null for the whole world, undefined before any data. */
  coverage: BBox | null | undefined;
  /** The positions stand still after a pause, waiting for new data. */
  held: boolean;
  /** Filters are on: the lists have only the aircraft that pass them. */
  filtered: boolean;
}): string[] {
  const { feed } = s;
  if (!feed || feed.status === "connecting")
    return ["Waiting for the first live data…"];
  const notes: string[] = [];
  const badge = feedBadge(feed);
  if (badge && badge.kind !== "conserving")
    notes.push(`${badge.text}: ${badge.help}`);
  if (s.held)
    notes.push("Waiting for new positions: these are from before the pause.");
  if (s.coverage !== null)
    notes.push(
      "Loading worldwide traffic: until then, only aircraft near the map view are listed.",
    );
  if (s.filtered)
    notes.push("Your filters are on: only aircraft that pass them are listed.");
  return notes;
}
