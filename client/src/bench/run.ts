// The benchmark runner: for each fleet size, a warm-up, then a scripted camera
// path (globe → region → close-up map → chase one aircraft), each phase
// measured by the frame telemetry as one segment. The runner never times
// anything itself: each segment's summary is the `bench.phase` span's
// attributes (telemetry/frames.ts).
import { mount } from "svelte";
import type { Explorer } from "../state/explorer.svelte.ts";
import type { Dashboard } from "../features/stats/dashboard.svelte.ts";
import type { FrameSegment } from "../telemetry/index.ts";
import { rateMode } from "../rendering/frame-pacer.ts";
import { BenchFeed } from "./feed.ts";
import { BENCH_REGION } from "./fleet.ts";
import { PHASES, type Bench, type BenchOptions, type Phase } from "./index.ts";
import {
  BenchStatus,
  type BenchResult,
  type PhaseSummary,
} from "./status.svelte.ts";
import Overlay from "./Overlay.svelte";

declare global {
  interface Window {
    /** Read by `npm run bench` (tests/e2e/bench-lib.mjs). */
    skyKarenBench?: {
      readonly state: "running" | "done" | "failed";
      readonly result: BenchResult | undefined;
      readonly error: string | undefined;
    };
  }
}

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

/** Waits until `ready()` is true, or `limitS` seconds; returns whether it is. */
async function until(ready: () => boolean, limitS: number): Promise<boolean> {
  const end = performance.now() + limitS * 1000;
  while (!ready()) {
    if (performance.now() > end) return false;
    await sleep(0.1);
  }
  return true;
}

function runId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

/** The map's tile status, as MapViewport shows it (`loading`, `ready`, …). */
const mapStatus = () =>
  document.getElementById("detail-map")?.dataset.status ?? "none";

export function createBench(options: BenchOptions): Bench {
  const feed = new BenchFeed(options.seed, options.pollS);
  feed.setFleet(options.fleets[0]);
  const id = runId();
  const status = new BenchStatus();
  let current: FrameSegment | undefined;
  const phases: PhaseSummary[] = [];
  let hidden = false;

  window.skyKarenBench = {
    get state() {
      return status.state;
    },
    get result() {
      return status.result;
    },
    get error() {
      return status.error;
    },
  };

  /** Moves the camera for `phase`; returns once it is set up. */
  async function enter(app: Explorer, phase: Phase) {
    const scene = app.scene!;
    const { lon, lat } = BENCH_REGION;
    if (phase !== "chase" && app.chasing) app.chase(false);
    if (phase === "globe") scene.orbit.overview([{ lon, lat, altitude: 0 }]);
    if (phase === "region" || phase === "map") scene.orbit.region([lon, lat]);
    if (phase === "map") scene.orbit.zoom(1.3);
    if (phase === "chase") {
      const f = app.flights.find((f) => f.icao24 === feed.chaseId);
      if (f) {
        app.select(f, true);
        app.chase(true);
      }
    }
    await sleep(options.settleS);
    if (phase === "map")
      await until(() => mapStatus() === "ready", options.mapWaitS);
  }

  /** Measures one phase as a frame-telemetry segment. */
  async function measure(fleet: number, phase: Phase) {
    let summary: PhaseSummary | undefined;
    current = {
      attributes: {
        "bench.run_id": id,
        "bench.fleet": fleet,
        "bench.phase": phase,
        "bench.seed": options.seed,
        "bench.stats": options.stats,
        "map.status": phase === "map" ? mapStatus() : "none",
        ...(options.label ? { "app.label": options.label } : {}),
      },
      done: (attributes) => {
        summary ??= { fleet, phase, ...attributes };
      },
    };
    await sleep(options.phaseS);
    current = undefined;
    // The telemetry ends the segment on the next drawn frame.
    await until(() => summary !== undefined, 5);
    phases.push(summary ?? { fleet, phase, frames: 0 });
  }

  /** Opens the statistics if the run measures them, with numbers in them. */
  async function openStats(dashboard: Dashboard) {
    const { stats } = options;
    if (stats === "closed") return;
    dashboard.show();
    dashboard.choose(stats);
    if (!(await until(() => dashboard[stats] !== undefined, 60)))
      throw new Error(`no ${stats} statistics`);
  }

  async function run(app: Explorer, dashboard: Dashboard) {
    const started = new Date();
    const onHidden = () => {
      if (document.visibilityState === "hidden") hidden = true;
    };
    document.addEventListener("visibilitychange", onHidden);
    try {
      if (!(await until(() => app.scene !== undefined, 60)))
        throw new Error("the scene did not start (WebGL 2?)");
      for (const [n, fleet] of options.fleets.entries()) {
        status.text = `Fleet ${fleet}: warming up`;
        feed.setFleet(fleet);
        if (app.chasing) app.chase(false);
        app.deselect();
        await enter(app, "globe");
        // Wait for the new fleet's first snapshot, then let it settle.
        await until(
          () => app.flights.length >= fleet * 0.95,
          2 * options.pollS + 10,
        );
        await sleep(options.warmupS);
        for (const [p, phase] of PHASES.entries()) {
          status.text = `Fleet ${fleet} (${n + 1}/${options.fleets.length}): ${phase} (${p + 1}/${PHASES.length})`;
          await enter(app, phase);
          await openStats(dashboard);
          await measure(fleet, phase);
          dashboard.close();
        }
        if (app.chasing) app.chase(false);
        app.deselect();
      }
      status.result = result(started, app);
      status.state = "done";
    } catch (e) {
      status.error = (e as Error).message;
      status.state = "failed";
    } finally {
      current = undefined;
      document.removeEventListener("visibilitychange", onHidden);
    }
  }

  function result(started: Date, app: Explorer): BenchResult {
    const nav = navigator as Navigator & {
      userAgentData?: { mobile: boolean };
    };
    return {
      schema: 1,
      runId: id,
      build: import.meta.env.VITE_COMMIT || "dev",
      label: options.label,
      timestamp: started.toISOString(),
      userAgent: nav.userAgent,
      devicePixelRatio,
      viewport: `${innerWidth}x${innerHeight}`,
      frameRate: rateMode(location.search),
      motion: app.source.motionMode?.() ?? "none",
      seed: options.seed,
      fleets: options.fleets,
      warmupS: options.warmupS,
      phaseS: options.phaseS,
      pollS: options.pollS,
      stats: options.stats,
      hidden,
      phases,
    };
  }

  return {
    options,
    fetch: feed.fetch,
    segment: () => current,
    start(app, dashboard) {
      mount(Overlay, { target: document.body, props: { status } });
      void run(app, dashboard);
    },
  };
}
