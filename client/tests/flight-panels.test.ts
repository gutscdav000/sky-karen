// The compact flight mode toggle: at most one of the details card and the
// flight history shows, and each entry starts on the history.
import { describe, expect, test } from "vitest";
import {
  FIRST_PANEL,
  FlightPanels,
  tapPanel,
} from "../src/features/flight-mode/panels.svelte.ts";

describe("tapPanel", () => {
  test("a hidden panel shows and replaces the other", () => {
    expect(tapPanel("history", "info")).toBe("info");
    expect(tapPanel("info", "history")).toBe("history");
    expect(tapPanel(null, "info")).toBe("info");
    expect(tapPanel(null, "history")).toBe("history");
  });
  test("the shown panel hides, leaving only the map", () => {
    expect(tapPanel("info", "info")).toBeNull();
    expect(tapPanel("history", "history")).toBeNull();
  });
});

describe("FlightPanels", () => {
  test("inactive, both panels show and the choice is ignored", () => {
    const panels = new FlightPanels();
    expect(panels.active).toBe(false);
    panels.tap("history");
    expect(panels.shows("info")).toBe(true);
    expect(panels.shows("history")).toBe(true);
  });
  test("entering compact flight mode shows the history and hides the details", () => {
    expect(FIRST_PANEL).toBe("history");
    const panels = new FlightPanels();
    panels.sync(true);
    expect(panels.shows("history")).toBe(true);
    expect(panels.shows("info")).toBe(false);
  });
  test("taps switch between the panels, and both may hide", () => {
    const panels = new FlightPanels();
    panels.sync(true);
    panels.tap("info");
    expect([panels.shows("info"), panels.shows("history")]).toEqual([
      true,
      false,
    ]);
    panels.tap("info");
    expect(panels.shown).toBeNull();
    expect([panels.shows("info"), panels.shows("history")]).toEqual([
      false,
      false,
    ]);
    panels.tap("history");
    expect(panels.shown).toBe("history");
  });
  test("hide closes only the shown panel", () => {
    const panels = new FlightPanels();
    panels.sync(true);
    panels.hide("info");
    expect(panels.shown).toBe("history");
    panels.hide("history");
    expect(panels.shown).toBeNull();
  });
  test("the choice holds while flight mode stays open, and resets on each entry", () => {
    const panels = new FlightPanels();
    panels.sync(true);
    panels.tap("info");
    // Scrubbing, live updates and rotating the phone keep the mode compact.
    panels.sync(true);
    expect(panels.shown).toBe("info");
    // Leaving flight mode: both panels follow their usual rules again.
    panels.sync(false);
    expect(panels.shows("info")).toBe(true);
    expect(panels.shows("history")).toBe(true);
    panels.sync(true);
    expect(panels.shown).toBe("history");
  });
});
