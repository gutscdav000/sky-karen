import type { FlightSource } from "../../domain/source.ts";
import { flights } from "./flights.ts";

/** The simulated flights: a fixed list on a repeating UTC day. */
export class SimSource implements FlightSource {
  readonly label = "Simulation";
  readonly capabilities = { seek: true, speed: true };
  flights() {
    return flights;
  }
  subscribe(_listener: () => void) {
    // The simulated list never changes.
    return () => {};
  }
}
