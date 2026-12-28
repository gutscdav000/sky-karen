import type { Explorer } from "../../state/explorer.svelte.ts";
import type { Chime } from "./chime.svelte.ts";
import { EmergencyMonitor, type Emergency } from "./monitor.ts";

/**
 * Milliseconds the alerts of the first load show: aircraft that already report
 * a code when the page loads. Then they hide like a dismissal.
 */
export const FIRST_LOAD_ALERT_MS = 4000;

/**
 * The state of the emergency squawks (F-22): the aircraft that report one, the
 * alerts, and the sound. It only reads the flights the app already has, so it
 * causes no request; filters and flight mode hide aircraft, never an alert.
 */
export class Emergencies {
  /** Every loaded aircraft that reports a code now, newest event first. */
  active = $state.raw<readonly Emergency[]>([]);
  /** Those whose alert is not dismissed, nor hidden after the first load. */
  readonly alerts = $derived(this.active.filter((e) => !e.dismissed));
  /** The list is open. */
  open = $state(false);
  private readonly monitor = new EmergencyMonitor();
  /** No update with flights yet: the next one is the first load. */
  private firstLoad = true;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly app: Explorer,
    readonly chime: Chime,
  ) {}

  /** Follow source updates until the returned function is called. */
  connect(): () => void {
    const update = () => void this.chime.play(this.refresh());
    update();
    const stop = this.app.source.subscribe(update);
    return () => {
      stop();
      clearTimeout(this.hideTimer);
    };
  }

  /** Reads the flights again; returns how many events are new. */
  private refresh(): number {
    const flights = this.app.source.flights();
    const { active, fresh } = this.monitor.update(flights, Date.now() / 1000);
    // Most updates change nothing here.
    if (active.length || this.active.length) this.active = active;
    if (this.firstLoad && flights.length) {
      this.firstLoad = false;
      if (fresh.length) this.hideLater(fresh);
    }
    return fresh.length;
  }

  /** Hides these alerts after FIRST_LOAD_ALERT_MS, unless the code changed. */
  private hideLater(events: readonly Emergency[]): void {
    this.hideTimer = setTimeout(() => {
      for (const { flight, code } of events)
        this.monitor.dismiss(flight.icao24, code);
      this.refresh();
    }, FIRST_LOAD_ALERT_MS);
  }

  dismiss(icao24: string): void {
    this.monitor.dismiss(icao24);
    this.refresh();
  }

  dismissAll(): void {
    for (const { flight } of this.alerts) this.monitor.dismiss(flight.icao24);
    this.refresh();
  }

  toggle(): void {
    this.open = !this.open;
  }

  /** Selects the aircraft like a pick in the search, even if a filter hides it. */
  select(icao24: string): void {
    this.app.reveal(icao24);
    // Compact screens: the details card takes the list's place.
    if (this.app.compact) this.open = false;
  }
}
