// The compact flight mode toggle: at most one of the details card and the
// flight history shows, and each entry starts on the history.
import { describe, expect, test } from "vitest";
import {
  FIRST_EXPANDED,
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

describe("FlightPanels: the collapsible flight history", () => {
  test("inactive, the history is never collapsed", () => {
    const panels = new FlightPanels();
    expect(panels.collapsed).toBe(false);
    panels.toggleExpanded();
    panels.toggleExpanded();
    expect(panels.collapsed).toBe(false);
  });
  test("entering compact flight mode collapses the history to its chip", () => {
    expect(FIRST_EXPANDED).toBe(false);
    const panels = new FlightPanels();
    panels.sync(true);
    expect(panels.expanded).toBe(false);
    expect(panels.collapsed).toBe(true);
    expect(panels.shows("history")).toBe(true);
  });
  test("a tap on the chip expands, another collapses", () => {
    const panels = new FlightPanels();
    panels.sync(true);
    panels.toggleExpanded();
    expect(panels.collapsed).toBe(false);
    panels.toggleExpanded();
    expect(panels.collapsed).toBe(true);
  });
  test("the choice holds in flight mode, across the toggle, and resets on each entry", () => {
    const panels = new FlightPanels();
    panels.sync(true);
    panels.toggleExpanded();
    // Scrubbing, live updates and rotating the phone.
    panels.sync(true);
    expect(panels.expanded).toBe(true);
    // Showing the details, then the history again.
    panels.tap("info");
    panels.tap("history");
    expect(panels.collapsed).toBe(false);
    // Leaving flight mode: nothing collapses.
    panels.sync(false);
    expect(panels.collapsed).toBe(false);
    // A new entry starts collapsed.
    panels.sync(true);
    expect(panels.collapsed).toBe(true);
  });
});
