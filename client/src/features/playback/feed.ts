import type { FeedState } from "../../domain/source.ts";

/** The feed badge beside LIVE: a style name, a short text and a tooltip. */
export interface FeedBadge {
  /** For styling; `conserving` has the neutral style, the others warn. */
  kind:
    "connecting" | "conserving" | "degraded" | "stale" | "error" | "capacity";
  text: string;
  help: string;
}

/**
 * What the feed badge says, or null for no badge: the server polls as planned
 * at its full rate.
 *
 * "Degraded" is for failures only. Slower polling to save credits (the
 * `reduced` and `low` governor tiers) is the plan working, so it gets its own
 * neutral text.
 */
export function feedBadge(feed: FeedState): FeedBadge | null {
  switch (feed.status) {
    case "connecting":
      return {
        kind: "connecting",
        text: "Connecting…",
        help: "Waiting for the first live data.",
      };
    case "error":
      return {
        kind: "error",
        text: "Offline",
        help:
          feed.message ??
          "Live data requests fail. Aircraft fade out as their data ages.",
      };
    case "capacity":
      return {
        kind: "capacity",
        text: "At capacity",
        help: `Sky Karen is at capacity right now. ${feed.message ?? "Please try again shortly."}`,
      };
    case "stale":
      return {
        kind: "stale",
        text: "Stale data",
        help:
          feed.tier === "exhausted"
            ? "The daily credit budget is spent. Positions can be far behind until credits come back."
            : "The newest upstream data is old. Positions can be far behind.",
      };
    case "degraded":
      return {
        kind: "degraded",
        text: "Degraded",
        help: "The last upstream request failed or was rate limited. The positions shown are still recent.",
      };
    case "ok":
      return feed.tier === "reduced" || feed.tier === "low"
        ? {
            kind: "conserving",
            text: "Conserving credits",
            help: "The server polls less often to stay within the daily credit budget. Nothing is wrong.",
          }
        : null;
  }
}
