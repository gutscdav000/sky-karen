import type { FlightSource } from "../domain/source.ts";
import { ApiClient, type Fetch } from "../api/client.ts";
import { motionConfig, type MotionConfig } from "../motion/index.ts";
import { parseMotionOverrides } from "../motion/params.ts";
import { SimSource } from "./simulation/source.ts";
import { StubLiveSource } from "./dev/stub-live.ts";
import { LiveSource } from "./live/source.ts";
import type { Tracing } from "../telemetry/index.ts";
import type { MotionMode } from "../motion/engine.ts";
import { spawnMotionWorker } from "../motion/worker/spawn.ts";

/** URL parameters that are not MotionConfig overrides. */
const APP_PARAMS = [
  "source",
  "style",
  "region",
  "airport",
  "mockPoll",
  "mockStep",
  "mockTrace",
  "probe",
  "trace",
  "motion",
];

/**
 * Where live sources run the motion model by default; `?motion=main`,
 * `?motion=worker` or `?motion=wasm` overrides it. See client/README.md
 * ("Motion worker").
 */
export const DEFAULT_MOTION_MODE: MotionMode = "worker";

/**
 * The motion mode the URL asks for (`?motion=main|worker|wasm`), else the
 * default. Both worker modes need the `Worker` API; without it, the main thread.
 */
export function motionMode(
  q: URLSearchParams,
  hasWorker = typeof Worker !== "undefined",
): MotionMode {
  const asked = q.get("motion");
  const mode =
    asked === "main" || asked === "worker" || asked === "wasm"
      ? asked
      : DEFAULT_MOTION_MODE;
  return mode !== "main" && hasWorker ? mode : "main";
}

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

function liveSource(
  q: URLSearchParams,
  label: string,
  fetch: Fetch,
  tracing: Tracing | undefined,
) {
  const motion = motionFromUrl(q);
  return new LiveSource({
    label,
    client: new ApiClient("/api/v1", tracing ? tracing.fetch(fetch) : fetch),
    motion,
    fixedPollS: motion.nextPollS !== undefined,
    ...workerOptions(motionMode(q)),
    ...(tracing ? { wrap: (ports) => tracing.live(ports) } : {}),
  });
}

/** The LiveSource options that run the motion model in a worker. */
function workerOptions(mode: MotionMode) {
  if (mode === "main") return {};
  return {
    motionWorker: spawnMotionWorker,
    motionKernel: mode === "wasm" ? ("wasm" as const) : ("js" as const),
  };
}

const browserFetch: Fetch = (url, init) => globalThis.fetch(url, init);

/** The test hook that `?source=mock-live&mockStep=N` adds to the page. */
export interface MockControl {
  /** The mock's current script step. */
  readonly step: number;
  /** Hold the script at step n from the next request on. */
  setStep(n: number): void;
  /** Trace requests the mock has answered. */
  readonly traceRequests: number;
}

declare global {
  interface Window {
    skyKarenMock?: MockControl;
  }
}

/**
 * With `?mockStep=N`, the mock holds its script at step N instead of advancing
 * it with the clock, and `window.skyKarenMock` lets a browser test move it.
 */
function mockScript(q: URLSearchParams): (() => number) | undefined {
  const raw = q.get("mockStep");
  if (raw === null) return undefined;
  const start = Number(raw);
  let step = Number.isInteger(start) && start >= 0 ? start : 0;
  window.skyKarenMock = {
    get step() {
      return step;
    },
    traceRequests: 0,
    setStep(n: number) {
      if (!Number.isInteger(n) || n < 0)
        throw new RangeError("mock step must be a whole number ≥ 0");
      step = n;
    },
  };
  return () => step;
}

/** The mock server loads on the first request, so the fixtures stay out of the main bundle. */
function lazyMockFetch(
  pollS: number | undefined,
  script: (() => number) | undefined,
  traceDown: boolean,
): Fetch {
  let mock: Promise<Fetch> | undefined;
  const onTrace = () => {
    const control = window.skyKarenMock as
      { traceRequests: number } | undefined;
    if (control) control.traceRequests++;
  };
  return async (url, init) => {
    mock ??= import("./live/mock.ts").then((m) =>
      m.mockLiveFetch({ pollS, script, traceDown, onTrace }),
    );
    return (await mock)(url, init);
  };
}

/**
 * Pick the flight source from the page query string. With `benchFetch`
 * (benchmark mode, `?bench=1`) it is a live source on that synthetic feed,
 * whatever `source` says. Otherwise:
 * - no `source`: `defaultSource`, which is the build's `VITE_DEFAULT_SOURCE`
 *   (the release build sets `live`), else the simulator;
 * - `?source=sim`: the simulator, whatever the build's default;
 * - `?source=live`: the server's /api/v1 on the same origin;
 * - `?source=mock-live`: the contract fixtures in a loop, no server
 *   (`&mockPoll=10` sets its poll interval in seconds, `&mockStep=0` holds
 *   its script for tests, `&mockTrace=down` answers every trace with 503);
 * - `?source=stub-live`: the dev-only stub with three parked aircraft.
 *
 * With `tracing`, a live source reads its ports through the traced adapters.
 */
export function sourceFor(
  search: string,
  {
    defaultSource = import.meta.env.VITE_DEFAULT_SOURCE,
    tracing,
    benchFetch,
  }: { defaultSource?: string; tracing?: Tracing; benchFetch?: Fetch } = {},
): FlightSource {
  const q = new URLSearchParams(search);
  if (benchFetch)
    return liveSource(q, "Benchmark · synthetic", benchFetch, tracing);
  switch (q.get("source") ?? defaultSource) {
    case "stub-live":
      return new StubLiveSource();
    case "live":
      return liveSource(q, "Live · OpenSky", browserFetch, tracing);
    case "mock-live": {
      const poll = Number(q.get("mockPoll"));
      return liveSource(
        q,
        "Mock live · fixtures",
        lazyMockFetch(
          poll >= 1 ? poll : undefined,
          mockScript(q),
          q.get("mockTrace") === "down",
        ),
        tracing,
      );
    }
    default:
      return new SimSource();
  }
}
