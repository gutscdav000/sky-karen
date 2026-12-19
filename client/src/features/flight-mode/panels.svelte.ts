/**
 * On small screens in flight mode, the flight information card and the flight
 * history panel take turns: a header toggle shows at most one of them, so the
 * map and the playback bar stay visible. Elsewhere both show as before.
 */

/** A panel the compact flight mode toggle shows or hides. */
export type FlightPanelId = "info" | "history";
/** The shown panel; null shows neither, only the map. */
export type FlightPanelChoice = FlightPanelId | null;

/** Each entry into compact flight mode starts on the flight history. */
export const FIRST_PANEL: FlightPanelChoice = "history";
/**
 * Each entry starts with the flight history collapsed to a one-line chip, so
 * the map stays in view; a tap on the chip expands it.
 */
export const FIRST_EXPANDED = false;

/** A tap on a toggle button: show that panel, or hide it if it is shown. */
export function tapPanel(
  shown: FlightPanelChoice,
  tapped: FlightPanelId,
): FlightPanelChoice {
  return shown === tapped ? null : tapped;
}

export class FlightPanels {
  /** True while the toggle applies: a compact screen in flight mode. */
  active = $state(false);
  /** The panel the toggle shows while active. */
  shown = $state<FlightPanelChoice>(FIRST_PANEL);
  /** While active: true if the flight history shows in full, not as a chip. */
  expanded = $state(FIRST_EXPANDED);
  /**
   * Follow the screen size and the mode. Entering or leaving compact flight
   * mode starts over on FIRST_PANEL, collapsed; anything else (scrubbing, live
   * updates, rotating the phone, switching panels) keeps the choices.
   */
  sync(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    this.shown = FIRST_PANEL;
    this.expanded = FIRST_EXPANDED;
  }
  /** A tap on the flight history chip or its collapse button. */
  toggleExpanded() {
    this.expanded = !this.expanded;
  }
  /** True if the flight history shows as a chip: only while active. */
  get collapsed() {
    return this.active && !this.expanded;
  }
  tap(panel: FlightPanelId) {
    this.shown = tapPanel(this.shown, panel);
  }
  /** Hide a panel, for example when its own close button is tapped. */
  hide(panel: FlightPanelId) {
    if (this.shown === panel) this.shown = null;
  }
  /** True if the panel may show: always, unless the toggle hides it. */
  shows(panel: FlightPanelId) {
    return !this.active || this.shown === panel;
  }
}
