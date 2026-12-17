import type { FlightSource } from "../domain/source.ts";
import { ApiClient, type Fetch } from "../api/client.ts";
import { motionConfig, type MotionConfig } from "../motion/index.ts";
import { parseMotionOverrides } from "../motion/params.ts";
import { SimSource } from "./simulation/source.ts";
import { StubLiveSource } from "./dev/stub-live.ts";
import { LiveSource } from "./live/source.ts";

/** URL parameters that are not MotionConfig overrides. */
const APP_PARAMS = ["source", "style", "region", "mockPoll", "probe"];

/**
 * MotionConfig overrides from the URL, with the same names as the smoothing
 * lab, for example `?delay=65&margin=5&drMax=60&decay=1.5`. An invalid value
 * logs a warning and falls back to the defaults.
 */
export function motionFromUrl(q: URLSearchParams): Partial<MotionConfig> {
  try {
    const { overrides } = parseMotionOverrides(q, APP_PARAMS);
    motionConfig(overrides);
    return overrides;
  } catch (e) {
    console.warn(`Ignoring motion URL parameters: ${(e as Error).message}`);
    return {};
  }
}

function liveSource(q: URLSearchParams, label: string, client: ApiClient) {
  const motion = motionFromUrl(q);
  return new LiveSource({
    label,
    client,
    motion,
    fixedPollS: motion.nextPollS !== undefined,
  });
}

/** The mock server loads on the first request, so the fixtures stay out of the main bundle. */
function lazyMockFetch(pollS: number | undefined): Fetch {
  let mock: Promise<Fetch> | undefined;
  return async (url, init) => {
    mock ??= import("./live/mock.ts").then((m) => m.mockLiveFetch({ pollS }));
    return (await mock)(url, init);
  };
}

/**
 * Pick the flight source from the page query string:
 * - default: the simulator;
 * - `?source=live`: the server's /api/v1 on the same origin;
 * - `?source=mock-live`: the contract fixtures in a loop, no server
 *   (`&mockPoll=10` sets its poll interval in seconds);
 * - `?source=stub-live`: the dev-only stub with three parked aircraft.
 */
export function sourceFor(search: string): FlightSource {
  const q = new URLSearchParams(search);
  switch (q.get("source")) {
    case "stub-live":
      return new StubLiveSource();
    case "live":
      return liveSource(q, "Live · OpenSky", new ApiClient("/api/v1"));
    case "mock-live": {
      const poll = Number(q.get("mockPoll"));
      return liveSource(
        q,
        "Mock live · fixtures",
        new ApiClient("/api/v1", lazyMockFetch(poll >= 1 ? poll : undefined)),
      );
    }
    default:
      return new SimSource();
  }
}
