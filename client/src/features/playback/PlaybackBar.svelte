<script lang="ts">
  import { Play, Pause, RotateCcw } from "@lucide/svelte";
  import { clock, start, nextSpeed } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app }: { app: Explorer } = $props();
  const can = $derived(app.source.capabilities);
</script>

<footer class="panel">
  <button
    id="play"
    title={app.playing ? "Pause" : "Play"}
    onclick={() => (app.playing = !app.playing)}
  >
    {#if app.playing}<Pause />{:else}<Play />{/if}
  </button>
  {#if can.speed}
    <button id="speed" onclick={() => (app.speed = nextSpeed(app.speed))}>
      {app.speed}×
    </button>
  {/if}
  <time>{clock(app.second)} <em>UTC</em></time>
  <div id="timeline">
    <input
      aria-label="Simulation time in UTC"
      type="range"
      min="0"
      max="86399"
      disabled={!can.seek}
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
  {#if can.seek}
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
