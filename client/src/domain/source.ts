import type { Flight } from "./flight.ts";

/** What the playback controls may do with a source. */
export interface SourceCapabilities {
  /** The clock can jump to any time of day. */
  seek: boolean;
  /** The clock can run faster than real time. */
  speed: boolean;
}

/**
 * A provider of flights: the simulator today, a live feed later. The app reads
 * the current list with flights() and calls it again after each update.
 */
export interface FlightSource {
  /** A short name for the header, such as "Simulation". */
  readonly label: string;
  readonly capabilities: SourceCapabilities;
  /**
   * Live sources only: how far behind real time aircraft are drawn, in
   * seconds. It may change when the poll interval changes.
   */
  renderDelayS?(): number;
  /** The current flights. The array is replaced, not mutated, on update. */
  flights(): readonly Flight[];
  /**
   * Call listener after each change to flights(). Returns a function that
   * stops the calls. A source may start its work on the first subscriber.
   */
  subscribe(listener: () => void): () => void;
}
