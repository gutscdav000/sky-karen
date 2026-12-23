import { describe, expect, test } from "vitest";
import type { FeedState } from "../src/domain/source.ts";
import { feedBadge } from "../src/features/playback/feed.ts";

const attribution = ["OpenSky Network"];
const feed = (
  status: FeedState["status"],
  tier?: FeedState["tier"],
  message?: string,
): FeedState => ({ status, tier, attribution, message });

describe("feedBadge", () => {
  test("no badge while the server polls as planned at the full rate", () => {
    expect(feedBadge(feed("ok", "full"))).toBeNull();
    // An older server sends no tier; `not_started` has no polling to slow.
    expect(feedBadge(feed("ok"))).toBeNull();
    expect(feedBadge(feed("ok", "not_started"))).toBeNull();
  });

  test("slower polling to save credits is not a failure", () => {
    for (const tier of ["reduced", "low"] as const) {
      const badge = feedBadge(feed("ok", tier));
      expect(badge).toMatchObject({
        kind: "conserving",
        text: "Conserving credits",
      });
      expect(badge?.help).toMatch(/credit budget/);
    }
  });

  test("Degraded is for failures only, in every tier", () => {
    for (const tier of [undefined, "full", "reduced", "low"] as const) {
      const badge = feedBadge(feed("degraded", tier));
      expect(badge).toMatchObject({ kind: "degraded", text: "Degraded" });
      expect(badge?.help).toMatch(/failed or was rate limited/);
    }
  });

  test("stale data keeps its label; a spent budget is named as the reason", () => {
    expect(feedBadge(feed("stale", "full"))).toMatchObject({
      kind: "stale",
      text: "Stale data",
    });
    const spent = feedBadge(feed("stale", "exhausted"));
    expect(spent).toMatchObject({ kind: "stale", text: "Stale data" });
    expect(spent?.help).toMatch(/credit budget is spent/);
    expect(feedBadge(feed("stale", "full"))?.help).not.toMatch(/budget/);
  });

  test("connecting and offline come before the tier", () => {
    expect(feedBadge(feed("connecting"))).toMatchObject({
      kind: "connecting",
      text: "Connecting…",
    });
    const offline = feedBadge(
      feed("error", "low", "Network error: offline. Retry in 4 s."),
    );
    expect(offline).toEqual({
      kind: "error",
      text: "Offline",
      help: "Network error: offline. Retry in 4 s.",
    });
    expect(feedBadge(feed("error"))?.help).toMatch(/requests fail/);
  });
});
