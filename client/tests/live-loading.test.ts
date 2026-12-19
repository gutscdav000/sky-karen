import { describe, expect, test } from "vitest";
import { loadingText } from "../src/features/live-loading/loading.ts";

const credit = ["OpenSky Network"];

describe("loadingText", () => {
  test("says what the live feed is waiting for", () => {
    expect(
      loadingText({ status: "connecting", attribution: credit }),
    ).toMatchObject({
      state: "connecting",
      title: "Connecting…",
    });
    expect(loadingText({ status: "stale", attribution: credit })).toMatchObject(
      {
        state: "stale",
        title: "Fetching live positions…",
      },
    );
    expect(loadingText({ status: "ok", attribution: credit })).toMatchObject({
      state: "fetching",
      title: "Fetching live positions…",
    });
  });

  test("an error shows the failure and its retry time", () => {
    const text = loadingText({
      status: "error",
      attribution: credit,
      message: "Network error: offline. Retry in 4 s.",
    });
    expect(text.state).toBe("error");
    expect(text.detail).toBe("Network error: offline. Retry in 4 s.");
  });
});
