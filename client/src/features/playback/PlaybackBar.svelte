<script lang="ts">
  import { Play, Pause, RotateCcw } from "@lucide/svelte";
  import { clock, start, scrubs } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import { credits } from "../flight-mode/view.ts";
  let { app }: { app: Explorer } = $props();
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
  {#if scrubs(app.mode)}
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
  <time>{clock(app.second)} <em>UTC</em></time>
  {#if feed && !scrubs(app.mode)}
    <small id="attribution">
      Data ©
      {#each credited as c, i}{#if i > 0}
          ·
        {/if}{#if c.href}<a href={c.href} target="_blank" rel="noreferrer">
            {c.name}
          </a>{:else}{c.name}{/if}{#if c.license}
          (<a href={c.license.href} target="_blank" rel="noreferrer">
            {c.license.name}
          </a>){/if}{/each}
    </small>
  {/if}
  {#if scrubs(app.mode)}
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
  #attribution a {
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
    #ticks {
      display: none;
    }
  }
</style>
