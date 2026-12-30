// Text for the "What just flew over me?" panel. Pure.
import type { FeedState } from "../../domain/source.ts";
import { altitudeFt } from "../flight-details/format.ts";
import { feedBadge } from "../playback/feed.ts";
import {
  METRES_PER_MILE,
  type Candidate,
  type ClosestApproach,
  type Coverage,
  type RadiusMi,
} from "./nearby.ts";

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

export function milesText(mi: number): string {
  if (mi < 0.1) return "< 0.1 mi";
  return `${mi < 9.95 ? mi.toFixed(1) : Math.round(mi)} mi`;
}

/** `NE 045°`: where to look from the user; empty when there is no bearing. */
export function bearingText(deg: number | undefined): string {
  if (deg === undefined) return "";
  const d = Math.round(deg) % 360;
  return `${COMPASS[Math.round(d / 45) % 8]} ${String(d).padStart(3, "0")}°`;
}

export function altitudeText(
  c: Pick<Candidate, "altitudeFt" | "onGround">,
): string {
  const known = c.altitudeFt !== undefined && `${altitudeFt(c.altitudeFt)} ft`;
  if (c.onGround) return known ? `On ground · ${known}` : "On ground";
  return known || "Altitude unknown";
}

/** `B738 · Boeing 737-800`: what is known of the two, a repeated value once. */
export function typeText({
  typeCode,
  typeName,
}: Pick<Candidate, "typeCode" | "typeName">): string {
  const code = typeCode?.trim();
  const name = typeName?.trim();
  const same = code?.toLowerCase() === name?.toLowerCase();
  return (
    [code, !same && name].filter(Boolean).join(" · ") || "Aircraft type unknown"
  );
}

/** Worded as a projection: nobody saw the aircraft there. */
export function closestText({ distanceMi, agoS }: ClosestApproach): string {
  const ago =
    agoS < 55
      ? `${Math.round(agoS / 10) * 10} s`
      : `${Math.max(1, Math.round(agoS / 60))} min`;
  return `Projected closest: about ${milesText(distanceMi)}, ${ago} ago`;
}

export interface OverheadStatus {
  /** Shown in place of the list when it is empty: why. */
  empty?: string;
  /** What makes the list incomplete or old. */
  notes: string[];
}

/** It says the circle is empty only for complete, current data. */
export function overheadStatus(s: {
  feed: FeedState | undefined;
  coverage: Coverage;
  radiusMi: RadiusMi;
  count: number;
  accuracyM: number;
  /** The positions stand still after a pause, waiting for new data. */
  held?: boolean;
  /** Aircraft near here are loaded but not drawn yet. */
  pending?: boolean;
  /** Filters are on: the list has only the aircraft that pass them. */
  filtered?: boolean;
}): OverheadStatus {
  const notes: string[] = [];
  const { feed, coverage, radiusMi } = s;
  const waiting = !feed || feed.status === "connecting";
  const badge = feed && !waiting ? feedBadge(feed) : null;
  if (s.held)
    notes.push("Waiting for new positions: these are from before the pause.");
  if (badge && badge.kind !== "conserving")
    notes.push(`${badge.text}: ${badge.help}`);
  if (coverage === "partial" || coverage === "none")
    notes.push(
      `Incomplete: the map is zoomed in, and the data loaded for it does not cover the whole ${radiusMi}-mile circle. Zoom out to include it.`,
    );
  const accuracyMi = s.accuracyM / METRES_PER_MILE;
  if (accuracyMi > 2)
    notes.push(
      `Your location is only accurate to about ${Math.round(accuracyMi)} mi.`,
    );
  if (s.count > 0) return { notes };
  const aircraft = s.filtered ? "aircraft that pass your filters" : "aircraft";
  const old =
    s.held ||
    feed?.status === "stale" ||
    feed?.status === "error" ||
    feed?.status === "capacity" ||
    feed?.ready === false;
  const empty = waiting
    ? "Waiting for the first live data…"
    : coverage === "none"
      ? "The live data loaded now does not cover your location."
      : old
        ? "No up-to-date aircraft to show."
        : s.pending
          ? "Loading aircraft…"
          : coverage === "partial"
            ? `No ${aircraft} found in the loaded part of the ${radiusMi}-mile circle.`
            : s.filtered
              ? `No ${aircraft} within ${radiusMi} miles of you right now.`
              : `No aircraft in the live data within ${radiusMi} miles of you right now.`;
  return { empty, notes };
}
