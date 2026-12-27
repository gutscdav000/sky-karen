// Statistics of observed aircraft (F-24), for the globe or for one region.
// A missing value is never guessed: each group counts the aircraft that have
// the value (`known`) and the others (`unknown`).
import type { Category } from "./category.ts";
import type { BBox } from "./source.ts";

export interface Known {
  known: number;
  unknown: number;
}
/** The most frequent values, the first ones of possibly more. */
export interface Ranked<T> extends Known {
  top: readonly T[];
}
export interface Bar {
  id: string;
  count: number;
}
export interface Distribution extends Known {
  /** Bands with the ids of the altitude or ground speed filter. */
  bands: readonly Bar[];
}
export interface CodeCount {
  code: string;
  name?: string;
  count: number;
}

/** One aircraft in a list, as last reported or drawn. */
export interface ListedAircraft {
  icao24: string;
  callsign?: string;
  type?: string;
  lat: number;
  lon: number;
  /** Feet above mean sea level. */
  altitude?: number;
  /** Ground speed in knots. */
  speed?: number;
  squawk?: string;
}

export interface Stats {
  aircraft: {
    /** The aircraft that count: `airborne + onGround + groundUnknown`. */
    total: number;
    airborne: number;
    onGround: number;
    groundUnknown: number;
    /** Left out: the last report is too old. */
    stale: number;
    /** Left out: no position is known. Only the server knows them. */
    withoutPosition?: number;
  };
  categories: readonly { id: Category; count: number }[];
  /** Airborne aircraft only. */
  operators: Ranked<CodeCount>;
  types: Ranked<CodeCount> & { military: readonly CodeCount[] };
  altitude: Distribution;
  speed: Distribution;
  /** By the country below the aircraft. Absent if the outlines did not load. */
  countries?: Ranked<{ name: string; count: number }>;
  /** Airborne aircraft with a known altitude, the highest first. */
  highest: readonly ListedAircraft[];
  /** Airborne aircraft with a known ground speed, the fastest first. */
  fastest: readonly ListedAircraft[];
  /** Emergency squawks. Absent on the map if no squawk is known there. */
  emergencies?: Known & {
    count: number;
    aircraft: readonly ListedAircraft[];
  };
}

/** Statistics of the server's last global snapshot. */
export interface GlobalStats extends Stats {
  /** When the snapshot was taken, Unix seconds. */
  snapshotTime: number;
  /** Its age in seconds when it was received, by the server's clock. */
  ageS: number;
  /** When it was received, client seconds. */
  receivedS: number;
  status: "ok" | "degraded" | "stale";
  attribution: readonly string[];
}

export type StatsResult =
  { kind: "found"; stats: GlobalStats } | { kind: "unavailable" };

/** Statistics of the aircraft in the map's view. */
export interface RegionStats extends Stats {
  /** The area counted; null: every aircraft that is loaded. */
  box: BBox | null;
  /** The loaded aircraft do not cover the whole view. */
  partial: boolean;
  /** Live sources: the server time of the feed update, Unix seconds. */
  updateTime?: number;
}
