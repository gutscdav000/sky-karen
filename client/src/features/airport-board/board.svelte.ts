import type { Airport } from "../../domain/flight.ts";
import type { Explorer } from "../../state/explorer.svelte.ts";
import { NO_FILTERS } from "../flight-filter/filter.ts";
import { DepartureLog, airportBoard, type Board } from "./board.ts";
import { boardNotes } from "./text.ts";

export interface BoardView extends Board {
  airport: Airport;
  /** The time of the positions, Unix seconds. */
  atS: number;
  /** How far the positions are behind real time, seconds. */
  behindS: number;
  /** What makes the lists incomplete or old. */
  notes: string[];
}

/**
 * The state of the airport board (F-18). It only reads what the app already
 * has: no airport, switch or refresh makes a request. The one effect on
 * requests is in `Explorer.syncFocus`: no box while the board is open.
 */
export class AirportBoard {
  private readonly log = new DepartureLog();
  private snapshot = $state.raw<BoardView | undefined>();
  constructor(private readonly app: Explorer) {}

  /** The last refresh, if it was for the airport that is shown now. */
  get view(): BoardView | undefined {
    const airport = this.app.board?.airport;
    return airport && this.snapshot?.airport === airport
      ? this.snapshot
      : undefined;
  }

  /** Reads the last drawn frame again. It draws nothing itself. */
  refresh() {
    const { app } = this;
    const airport = app.board?.airport;
    if (!airport) return;
    const drawn = app.source.drawn?.();
    const held = drawn?.held ?? false;
    const input = {
      airport,
      // One that is not drawn yet has no position: it comes with the next refresh.
      flights: drawn
        ? app.filteredFlights.filter(
            (f) => drawn.position(f.icao24).opacity !== 0,
          )
        : app.filteredFlights,
      position: drawn
        ? (f: { icao24: string }) => drawn.position(f.icao24)
        : (f: Explorer["flights"][number]) => f.position(app.now),
      telemetry: drawn
        ? (f: { icao24: string }) => drawn.telemetry(f.icao24)
        : (f: Explorer["flights"][number]) => f.telemetry?.(app.now),
      // Not `app.now`: that is the client's clock, which can be wrong.
      atS: drawn?.atS ?? app.now,
      held,
      details: app.loadedDetails,
    };
    this.log.observe(input);
    this.snapshot = {
      ...airportBoard(input, this.log.at(airport)),
      airport,
      atS: input.atS,
      behindS: drawn?.behindS ?? app.delayS ?? 0,
      notes: boardNotes({
        feed: app.feed,
        coverage: app.source.coverage?.(),
        held,
        filtered: app.filters !== NO_FILTERS,
      }),
    };
  }

  /**
   * Selects the aircraft on the map, like the search, and closes the board.
   * If it just left the feed, the board stays.
   */
  select(icao24: string) {
    const f = this.app.flights.find((f) => f.icao24 === icao24);
    if (!f) return;
    const code = this.app.board?.airport?.code;
    // Browser Back comes back to this board.
    if (code) this.app.boardBack?.leave(code);
    this.app.closeBoard();
    this.app.select(f);
  }
}
