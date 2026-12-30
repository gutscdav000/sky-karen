import type { FeedState } from "../../domain/source.ts";

/** What the live loading overlay says. */
export interface LoadingText {
  /** For styling: the feed's situation. */
  state: "connecting" | "fetching" | "stale" | "error" | "capacity";
  title: string;
  detail: string;
}

/** The overlay text for a feed that has nothing up to date, or no slot. */
export function loadingText(feed: FeedState): LoadingText {
  switch (feed.status) {
    case "connecting":
      return {
        state: "connecting",
        title: "Connecting…",
        detail: "Asking the server for live aircraft.",
      };
    case "error":
      return {
        state: "error",
        title: "Live data unavailable",
        detail: feed.message ?? "The server did not answer. Retrying.",
      };
    case "capacity":
      return {
        state: "capacity",
        title: "Sky Karen is at capacity right now.",
        detail: feed.message ?? "Please try again shortly.",
      };
    case "stale":
      return {
        state: "stale",
        title: "Fetching live positions…",
        detail: "The server is waking up and fetching new positions.",
      };
    default:
      return {
        state: "fetching",
        title: "Fetching live positions…",
        detail: "New aircraft appear in a moment.",
      };
  }
}
