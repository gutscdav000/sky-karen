// Pure text for the flight mode panel and the trace credits. No DOM.
import {
  traceSummary,
  type TraceResult,
  type TraceStaleReason,
} from "../../domain/trace.ts";

/** The trace request of the tracked aircraft; no result while it loads. */
export interface TraceState {
  icao24: string;
  result?: TraceResult;
}

/** What the flight mode panel shows. */
export type TraceView =
  | { kind: "loading"; text: string }
  | { kind: "none"; text: string }
  | { kind: "unavailable"; text: string; detail: string }
  | {
      kind: "found";
      /** `2 legs · 8 positions`. */
      text: string;
      /** The time span in UTC. */
      span: string;
      /** Set when the last leg may still be in progress. */
      ongoing?: string;
      /**
       * Set when the server served an old cached copy: its age and why,
       * `History as of 2026-12-16 15:50 UTC – ADSB.lol unavailable`.
       */
      stale?: string;
    };

/** `2026-12-17 14:32`, UTC. */
export function utcMinute(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** `45 s`, `5 min`, `1 h`, `1.5 h`: a rounded wait. */
export function waitText(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 360) / 10} h`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Why the copy is old, after `History as of … UTC – `. */
const STALE_TEXT: Record<TraceStaleReason, string> = {
  budget: "today's history budget is spent",
  upstream: "ADSB.lol unavailable",
};

export function traceView(state: TraceState): TraceView {
  const r = state.result;
  if (!r) return { kind: "loading", text: "Loading flight history…" };
  if (r.kind === "none")
    return { kind: "none", text: "No history for this aircraft" };
  if (r.kind === "unavailable") {
    const text =
      r.reason === "budget"
        ? "Flight history budget spent for today"
        : r.reason === "upstream"
          ? "Flight history unavailable"
          : "Flight history request failed";
    const detail =
      r.retryAfterS === undefined
        ? r.message
        : `Try again in about ${waitText(r.retryAfterS)}.`;
    return { kind: "unavailable", text, detail };
  }
  const s = traceSummary(r.trace);
  return {
    kind: "found",
    text: `${plural(s.legs, "leg")} · ${plural(s.points, "position")}`,
    span: `${utcMinute(s.start)} – ${utcMinute(s.end)} UTC`,
    ...(s.ongoing ? { ongoing: "Last leg may still be in progress" } : {}),
    ...(r.trace.staleReason
      ? {
          stale: `History as of ${utcMinute(r.trace.fetchedAt)} UTC – ${STALE_TEXT[r.trace.staleReason]}`,
        }
      : {}),
  };
}

/** One credited data source, with its site and data license when known. */
export interface Credit {
  name: string;
  href?: string;
  license?: { name: string; href: string };
}

const KNOWN: Record<string, Omit<Credit, "name">> = {
  "OpenSky Network": { href: "https://opensky-network.org/" },
  "ADSB.lol": {
    href: "https://adsb.lol/",
    license: {
      name: "ODbL",
      href: "https://opendatacommons.org/licenses/odbl/1-0/",
    },
  },
};

/** Credits for every name in the lists, in order, each name once. */
export function credits(...lists: (readonly string[])[]): Credit[] {
  const names = [...new Set(lists.flat())];
  return names.map((name) => ({ name, ...KNOWN[name] }));
}
