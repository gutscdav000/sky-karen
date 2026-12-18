<script lang="ts">
  import CreditList from "../flight-mode/CreditList.svelte";
  import { Play, Pause, RotateCcw } from "@lucide/svelte";
  import { clock, start } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import { credits } from "../flight-mode/view.ts";
  import { altitudeFt, flightLevel, knots } from "../flight-details/format.ts";
  import { barFraction } from "./scrub.ts";
  let { app }: { app: Explorer } = $props();
  // Flight mode with a trace: the bar scrubs the tracked aircraft's trace.
  const scrub = $derived(app.mode.kind === "flight" ? app.scrub : undefined);
  const hhmm = (t: number) => clock(t).slice(0, 5);
  const PHASE_TEXT = {
    gap: "Between flights · ",
    join: "Toward live · ",
    end: "Last report · ",
    leg: "",
    live: "",
  } as const;
  const readout = $derived.by(() => {
    if (!scrub) return "";
    const p = scrub.position;
    const height = scrub.ground
      ? "Ground"
      : `${flightLevel(p.altitude)} · ${altitudeFt(p.altitude)} ft`;
    const speed = p.speed === undefined ? "" : ` · ${knots(p.speed)} kt`;
    return PHASE_TEXT[scrub.phase] + height + speed;
  });
  const delay = $derived(Math.round(app.delayS ?? 0));
  const FEED_TEXT = {
    connecting: "Connecting…",
    degraded: "Degraded",
    stale: "Stale data",
    error: "Offline",
  } as const;
  const FEED_HELP = {
    connecting: "Waiting for the first live data.",
    degraded:
      "The server reduced its service, for example a longer poll interval.",
    stale: "The newest upstream data is old. Positions can be far behind.",
    error: "Live data requests fail. Aircraft fade out as their data ages.",
  } as const;
  const feed = $derived(app.feed);
  // The feed's credits, and the trace's while flight mode shows one.
  const credited = $derived(
    credits(feed?.attribution ?? [], app.traceAttribution),
  );
</script>

<footer class="panel">
  {#if scrub}
    <button
      id="play"
      title={app.flightPlaying ? "Pause" : "Play"}
      onclick={() => app.togglePlay()}
    >
      {#if app.flightPlaying}<Pause />{:else}<Play />{/if}
    </button>
    <button
      id="speed"
      title="Playback speed of the flight history"
      onclick={() => app.dispatch({ type: "speed" })}
    >
      {app.speed}×
    </button>
    {#if scrub.at === null && scrub.live}
      <span
        id="live"
        role="status"
        aria-label="Live data, drawn about {delay} seconds behind real time"
        title="Live data, drawn about {delay} seconds behind real time"
      >
        LIVE · ~{delay}s
      </span>
    {:else if scrub.at !== null}
      <button
        id="to-live"
        title={scrub.live
          ? "Back to the live position"
          : "To the last reported position"}
        onclick={() => app.toLive()}
      >
        {scrub.live ? "Go live" : "Last report"}
      </button>
    {/if}
    {#if !scrub.live}
      <span
        id="not-live"
        role="status"
        title="The aircraft is not in the live data (landed or out of coverage). The bar ends at its last reported position."
      >
        Not live
      </span>
    {/if}
    <time id="scrub-time" datetime={new Date(scrub.t * 1000).toISOString()}>
      {clock(scrub.t)} <em>UTC</em>
    </time>
    <div
      id="timeline"
      data-phase={scrub.phase}
      data-at={scrub.at === null ? "live" : Math.round(scrub.at)}
      data-lat={scrub.position.lat.toFixed(4)}
      data-lon={scrub.position.lon.toFixed(4)}
    >
      <input
        aria-label="Flight history time in UTC"
        type="range"
        min={scrub.range.start}
        max={scrub.range.end}
        step="1"
        value={scrub.t}
        oninput={(e) => app.scrubTo(e.currentTarget.valueAsNumber)}
        style:--p={barFraction(scrub.t, scrub.range) * 100 + "%"}
      />
      <div id="ticks">
        <span>{hhmm(scrub.range.start)}</span>
        <span>{scrub.live ? "Live" : "Last report"}</span>
      </div>
    </div>
    <small id="scrub-readout">{readout}</small>
  {:else if app.mode.kind === "sim"}
    <button
      id="play"
      title={app.playing ? "Pause" : "Play"}
      onclick={() => (app.playing = !app.playing)}
    >
      {#if app.playing}<Pause />{:else}<Play />{/if}
    </button>
    <button id="speed" onclick={() => app.dispatch({ type: "speed" })}>
      {app.speed}×
    </button>
  {:else}
    <span
      id="live"
      role="status"
      aria-label="Live data, drawn about {delay} seconds behind real time"
      title="Live data, drawn about {delay} seconds behind real time"
    >
      LIVE · ~{delay}s
    </span>
    {#if feed && feed.status !== "ok"}
      <span
        id="feed"
        class={feed.status}
        role="status"
        title={feed.message ?? FEED_HELP[feed.status]}
      >
        {FEED_TEXT[feed.status]}
      </span>
    {/if}
  {/if}
  {#if !scrub}<time>{clock(app.second)} <em>UTC</em></time>{/if}
  {#if feed && app.mode.kind !== "sim"}
    <small id="attribution">
      Data ©{" "}<CreditList list={credited} />
    </small>
  {/if}
  {#if app.mode.kind === "sim"}
    <div id="timeline">
      <input
        aria-label="Simulation time in UTC"
        type="range"
        min="0"
        max="86399"
        value={app.second}
        oninput={(e) => app.seek(e.currentTarget.valueAsNumber)}
        style:--p={app.second / 864 + "%"}
      />
      <div id="ticks">
        {#each Array(9) as _, i}<span>
            {String(i * 3).padStart(2, "0")}:00
          </span>{/each}
      </div>
    </div>
    <button
      id="reset"
      title="Restart simulation"
      onclick={() => app.seek(start)}
    >
      <RotateCcw size={18} />
    </button>
  {/if}
</footer>

<style>
  #live {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    color: var(--accent);
    font: 700 12px var(--mono);
    letter-spacing: 0.5px;
    white-space: nowrap;
  }
  #live::before {
    content: "";
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  #to-live,
  #not-live {
    padding: 4px 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    font: 700 12px var(--mono);
    white-space: nowrap;
  }
  #to-live {
    width: auto;
    height: auto;
    color: var(--accent);
  }
  #not-live {
    color: #ffc16a;
  }
  #scrub-readout {
    color: var(--muted);
    font: 12px var(--mono);
    white-space: nowrap;
  }
  #feed {
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid currentColor;
    color: var(--muted);
    font: 700 12px var(--mono);
    white-space: nowrap;
  }
  #feed.degraded,
  #feed.stale {
    color: #ffc16a;
  }
  #feed.error {
    color: #ff8a80;
  }
  #attribution {
    margin-left: auto;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
  }
  #attribution :global(a) {
    color: inherit;
  }
  #timeline {
    flex: 1;
    min-width: 0;
  }
  #ticks {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font: 10px var(--mono);
  }
  @media (max-width: 759px), (max-height: 550px) {
    #ticks,
    #scrub-readout {
      display: none;
    }
  }
</style>
