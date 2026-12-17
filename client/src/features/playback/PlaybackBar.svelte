<script lang="ts">
  import { Play, Pause, RotateCcw } from "@lucide/svelte";
  import { clock, start, scrubs } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app }: { app: Explorer } = $props();
  const delay = $derived(Math.round(app.delayS ?? 0));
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
  {/if}
  <time>{clock(app.second)} <em>UTC</em></time>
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
