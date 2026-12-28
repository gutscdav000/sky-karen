// Which emergency squawks are new (F-22). Pure: the caller passes the flights
// after each update of the source, and the time.
import type { EmergencyCode } from "../../domain/emergency.ts";
import type { Flight } from "../../domain/flight.ts";

/**
 * Seconds without the code (no report, stale data, panned out of the loaded
 * area) after which the same code counts as a new event.
 */
export const FORGET_S = 30 * 60;

/** An aircraft that reports an emergency code now. */
export interface Emergency {
  flight: Flight;
  code: EmergencyCode;
  /** The user dismissed the alert of this event. */
  dismissed: boolean;
}

interface Event {
  code: EmergencyCode;
  /** Counts up: a higher one is newer. */
  number: number;
  dismissed: boolean;
  /** When the code was last reported. */
  seenS: number;
}

/**
 * An event starts when an aircraft first reports a code, or changes to another
 * one. Only another current code, or FORGET_S without this one, ends it: a
 * missing code or a gap in the data does not, so neither alerts twice.
 */
export class EmergencyMonitor {
  private readonly events = new Map<string, Event>();
  private count = 0;

  /**
   * The aircraft that report a code now, newest event first, and of those the
   * ones whose event is new.
   */
  update(
    flights: readonly Flight[],
    nowS: number,
  ): { active: Emergency[]; fresh: Emergency[] } {
    for (const [id, event] of this.events)
      if (nowS - event.seenS > FORGET_S) this.events.delete(id);
    const found: { event: Event; flight: Flight; isNew: boolean }[] = [];
    for (const flight of flights) {
      const { icao24, emergency: code, squawk } = flight;
      if (!code) {
        if (squawk) this.events.delete(icao24);
        continue;
      }
      let event = this.events.get(icao24);
      const isNew = event?.code !== code;
      if (!event || isNew) {
        event = { code, number: ++this.count, dismissed: false, seenS: nowS };
        this.events.set(icao24, event);
      }
      event.seenS = nowS;
      found.push({ event, flight, isNew });
    }
    found.sort((a, b) => b.event.number - a.event.number);
    const active = found.map(({ event, flight }) => ({
      flight,
      code: event.code,
      dismissed: event.dismissed,
    }));
    return { active, fresh: active.filter((_, i) => found[i].isNew) };
  }

  /**
   * Hides the alert of this aircraft's event; the event goes on. With a code,
   * only if the event still has that code: a newer event keeps its alert.
   */
  dismiss(icao24: string, code?: EmergencyCode): void {
    const event = this.events.get(icao24);
    if (event && (!code || event.code === code)) event.dismissed = true;
  }
}
