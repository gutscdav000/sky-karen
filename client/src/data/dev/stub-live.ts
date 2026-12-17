// DEV ONLY. A fake live feed for testing the live-mode UI without a server.
// Select it with ?source=stub-live. It serves a few fixed aircraft and never
// polls anything. Remove it once LiveSource and a fixture server exist.
import type { Flight } from "../../domain/flight.ts";
import type { FlightSource } from "../../domain/source.ts";
import {
  defaultLiveTiming,
  liveDelayS,
  type LiveTiming,
} from "../../domain/playback.ts";

const parked = (
  icao24: string,
  callsign: string,
  lon: number,
  lat: number,
  altitude: number,
  heading: number,
  speed: number,
): Flight => ({
  icao24,
  callsign,
  route: null,
  position: () => ({ lon, lat, altitude, heading, speed }),
});

// Fictional aircraft; positions never change.
const stubFlights: readonly Flight[] = [
  parked("a00001", "STUB1", -82.2, 28.3, 34000, 45, 460),
  parked("a00002", "STUB2", -0.9, 51.2, 12000, 270, 310),
  parked("a00003", "STUB3", 139.4, 35.9, 39000, 90, 500),
];

export class StubLiveSource implements FlightSource {
  readonly label = "Dev stub · live";
  readonly capabilities = { seek: false, speed: false };
  constructor(private timing: LiveTiming = defaultLiveTiming) {}
  flights() {
    return stubFlights;
  }
  renderDelayS() {
    return liveDelayS(this.timing);
  }
  subscribe(_listener: () => void) {
    return () => {};
  }
}
