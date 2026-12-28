<script lang="ts">
  import { airportByCode } from "../features/flight-search/airports.ts";
  import { LinkWriter, readView } from "../features/share/link.ts";
  import { BoardBack } from "../features/airport-board/back.ts";
  import { onMount } from "svelte";
  import type { Explorer } from "../state/explorer.svelte";
  import { gestures } from "./gestures.ts";
  import { FramePacer, rateMode } from "./frame-pacer.ts";
  import type { FrameSegment, Tracing } from "../telemetry/index.ts";
  let {
    app,
    controls,
    searchPanel,
    tracing,
    segment,
    ondraw,
  }: {
    app: Explorer;
    controls?: HTMLDivElement;
    searchPanel?: HTMLDivElement;
    /** With `?trace=1`: times each frame and its stages. */
    tracing?: Tracing;
    /** With `?bench=1`: the fleet × phase being measured. */
    segment?: () => FrameSegment | undefined;
    /** With `?probe`: gets the aircraft of each frame, as the scene drew them. */
    ondraw?: (list: readonly Flight[]) => void;
  } = $props();
  import type { Status } from "./basemap/local.ts";
  import type { Flight } from "../data.ts";
  import type { SceneSteps } from "./scene.ts";
  /** The scene's steps, reporting to `ondraw` after each globe frame. */
  function reporting(steps: SceneSteps): SceneSteps {
    let list: readonly Flight[] = [];
    return {
      ...steps,
      convert(...args) {
        list = args[0];
        steps.convert(...args);
      },
      render() {
        steps.render();
        ondraw?.(list);
      },
    };
  }
  let status = $state<Status>("loading");
  let container: HTMLDivElement;
  let host: HTMLElement, overlay: HTMLCanvasElement;
  let failed = $state(false);
  // Live data only: tell the user when the chased aircraft's reports stop.
  const chasePhase = $derived(
    app.chasing ? app.drawnSelected?.position(app.second).phase : undefined,
  );
  function bounds() {
    if (!app.compact || !controls || !searchPanel) return;
    const landscape = innerHeight <= 550 && innerWidth >= 560;
    return {
      left: landscape ? 214 : 12,
      right: innerWidth - (landscape ? 64 : 12),
      top: landscape ? 58 : searchPanel.getBoundingClientRect().bottom + 6,
      bottom: controls.getBoundingClientRect().top - 6,
    };
  }
  // Flight mode: draw the tracked aircraft's trace; remove it on leaving.
  $effect(() => {
    app.scene?.setTrace(app.shownTrace);
  });
  $effect(() => {
    void app.open;
    void app.collapsed;
    app.scene?.layoutCamera();
  });
  onMount(() => {
    let alive = true,
      cleanup = () => {};
    import("./scene.ts")
      .then(({ createScene }) => {
        if (!alive) return;
        const scene = createScene(
          host,
          overlay,
          bounds,
          container,
          (value) => (status = value),
          () => app.shownFlights,
          () => app.source.chaseDamping?.(),
          (t) => app.source.fleetFrame?.(t),
          (steps) => {
            const timed = tracing?.scene(steps) ?? steps;
            return ondraw ? reporting(timed) : timed;
          },
        );
        const params = new URLSearchParams(location.search);
        const pacer = new FramePacer(rateMode(params));
        const frames = tracing?.frames({
          view: () => scene.view(),
          aircraft: () => app.shownFlights.length,
          segment,
          rate: () => pacer.rate,
          motion: () => app.source.motionMode?.(),
        });
        const run = frames
          ? <R,>(now: number, draw: () => R) => frames.frame(now, draw)
          : <R,>(_now: number, draw: () => R) => draw();
        app.scene = scene;
        scene.resize();
        scene.reset(app.chasing, app.selected, app.now);
        const route = app.selected?.route;
        const endpoint = [route?.from, route?.to].find(
          (port) => port && port.code === params.get("region"),
        );
        if (endpoint) {
          const style = params.get("style");
          if (
            style === "altitude" ||
            style === "orbit" ||
            style === "blue-hour"
          )
            app.style = style;
          scene.orbit.region(endpoint.point);
        }
        const airport = airportByCode(params.get("airport") ?? "");
        if (airport) app.visitAirport(airport);
        // A shared link: its aircraft, camera and mode (F-19). The hash then
        // follows the view, replaced in place: no history entry per move.
        app.restore(readView(location.hash));
        const link = new LinkWriter(history, () => location.href);
        // The one history entry: Back from a board row's aircraft (F-18).
        const back = new BoardBack(history, link, app);
        app.boardBack = back;
        const popstate = (e: PopStateEvent) => back.popped(e.state);
        addEventListener("popstate", popstate);
        const linkTimer = setInterval(() => link.update(app.sharedView()), 250);
        const detach = gestures(host, scene, (f) => app.select(f, app.local));
        const observer = new ResizeObserver(() => scene.resize());
        observer.observe(host);
        let last = performance.now(),
          handle = 0;
        function frame(now: number) {
          handle = requestAnimationFrame(frame);
          if (!pacer.due(now, last)) return;
          pacer.begin();
          run(now, () => {
            const angle = scene.render(
              app.tick((now - last) / 1000),
              app.drawnSelected,
              app.join,
              app.routeLine,
              app.night ? app.solarTime : undefined,
            );
            app.syncFocus();
            app.local = !app.chasing && scene.orbit.local;
            app.heightScale = scene.orbit.heightScale;
            last = now;
            if (!app.chasing) app.tilt = Math.round(angle);
          });
          pacer.end();
        }
        handle = requestAnimationFrame(frame);
        cleanup = () => {
          cancelAnimationFrame(handle);
          clearInterval(linkTimer);
          removeEventListener("popstate", popstate);
          app.boardBack = undefined;
          link.dispose();
          frames?.stop();
          observer.disconnect();
          detach();
          scene.dispose();
          app.scene = undefined;
        };
      })
      .catch((e) => {
        console.error(e);
        failed = true;
      });
    return () => {
      alive = false;
      cleanup();
    };
  });
</script>

<main
  id="map"
  aria-label="Interactive flight map"
  data-aircraft={app.shownFlights.length}
  bind:this={host}
>
  <div id="detail-map" data-status={status} bind:this={container}></div>
  {#if app.local}
    {#if status !== "ready"}<p role="status" class="notice">
        {status === "loading"
          ? "Loading map…"
          : "Map unavailable. Reset camera to return to the globe."}
      </p>{/if}
  {/if}
  {#if chasePhase === "predicted" || chasePhase === "stale"}
    <p id="chase-hud" role="status" data-phase={chasePhase}>
      {chasePhase === "stale"
        ? "Signal lost · holding last position"
        : "No new report · estimated position"}
    </p>
  {/if}
  {#if app.local || app.chasing}
    <div class="credit">
      <a href="https://openfreemap.org/" target="_blank" rel="noreferrer">
        OpenFreeMap
      </a>
      ·
      <a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">
        OpenMapTiles
      </a>
      ·
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
      >
        © OpenStreetMap
      </a>
      {#if app.local}<a
          class="terrain-credit"
          href="/terrain.txt"
          target="_blank"
          rel="noreferrer"
        >
          · Terrain sources
        </a>{/if}
    </div>
  {/if}
  <canvas id="traffic" bind:this={overlay}></canvas>
  {#if failed}<p class="warning" role="alert">
      Fusion could not start. Check WebGL 2 support and reload.
    </p>{/if}
</main>

<style>
  #detail-map {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
    background: #14253b;
  }
  #detail-map:global([data-mode="map"]),
  #detail-map:global([data-mode="chase"]) {
    visibility: visible;
  }
  #detail-map:not([data-mode="map"], [data-mode="chase"]) ~ .credit {
    display: none;
  }
  .notice,
  .credit {
    position: absolute;
    z-index: 2;
    background: #091426df;
    border-radius: 6px;
    font: 11px var(--mono);
    padding: 4px 7px;
  }
  #chase-hud {
    position: absolute;
    z-index: 2;
    left: 50%;
    top: 102px;
    transform: translateX(-50%);
    margin: 0;
    padding: 5px 10px;
    border-radius: 6px;
    background: #091426df;
    color: #ffd38a;
    font: 12px var(--mono);
    pointer-events: none;
  }
  #chase-hud[data-phase="stale"] {
    color: #ff9b8f;
  }
  @media (max-width: 759px), (max-height: 550px) {
    #chase-hud {
      top: 110px;
      font-size: 11px;
      white-space: nowrap;
    }
  }
  .notice {
    left: 50%;
    top: 36%;
    transform: translateX(-50%);
    pointer-events: none;
  }
  #detail-map:not([data-terrain="on"]) ~ .credit .terrain-credit {
    display: none;
  }
  #detail-map:global([data-terrain="unavailable"]) ~ .credit::after {
    content: " · Terrain unavailable";
  }
  .credit {
    max-width: calc(100% - 24px);
    right: 12px;
    bottom: 8px;
    font: 11px sans-serif;
  }
  a {
    color: #ccdeef;
  }
  @media (max-width: 759px), (max-height: 550px) {
    .credit {
      right: 10px;
      bottom: 182px;
      font-size: 10px;
    }
  }
  @media (max-width: 759px), (max-height: 550px) {
    :global(body:has(article:not(.collapsed):not([hidden]))) .credit {
      bottom: 318px;
    }
    :global(body:has(article[hidden])) .credit {
      bottom: 120px;
    }
  }
  @media (max-height: 550px) and (min-width: 560px) {
    :global(body) .credit,
    :global(body:has(article:not(.collapsed):not([hidden]))) .credit {
      bottom: 120px;
    }
  }
</style>
