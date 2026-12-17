import type { FlightSource } from "../domain/source.ts";
import { SimSource } from "./simulation/source.ts";
import { StubLiveSource } from "./dev/stub-live.ts";

/**
 * Pick the flight source from the page query string. The default is the
 * simulator. ?source=stub-live selects the dev-only stub live feed.
 */
export function sourceFor(search: string): FlightSource {
  const name = new URLSearchParams(search).get("source");
  return name === "stub-live" ? new StubLiveSource() : new SimSource();
}
