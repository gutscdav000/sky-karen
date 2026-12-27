import type { Explorer } from "../../state/explorer.svelte.ts";
import type { Chime } from "./chime.svelte.ts";
import { EmergencyMonitor, type Emergency } from "./monitor.ts";

/**
 * The state of the emergency squawks (F-22): the aircraft that report one, the
 * alerts, and the sound. It only reads the flights the app already has, so it
 * causes no request; filters and flight mode hide aircraft, never an alert.
 */
export class Emergencies {
  /** Every loaded aircraft that reports a code now, newest event first. */
  active = $state.raw<readonly Emergency[]>([]);
  /** Those whose alert the user has not dismissed. */
  readonly alerts = $derived(this.active.filter((e) => !e.dismissed));
  /** The list is open. */
  open = $state(false);
  private readonly monitor = new EmergencyMonitor();

  constructor(
    private readonly app: Explorer,
    readonly chime: Chime,
  ) {}

  /** Follow source updates until the returned function is called. */
  connect(): () => void {
    const update = () => void this.chime.play(this.refresh());
    update();
    return this.app.source.subscribe(update);
  }

  /** Reads the flights again; returns how many events are new. */
  private refresh(): number {
    const { active, fresh } = this.monitor.update(
      this.app.source.flights(),
      Date.now() / 1000,
    );
    // Most updates change nothing here.
    if (active.length || this.active.length) this.active = active;
    return fresh.length;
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
