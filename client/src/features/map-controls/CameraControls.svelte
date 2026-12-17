<script lang="ts">
  import { Plus, Minus, LocateFixed, Plane, Scan, X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  let {
    app,
    controls = $bindable(),
  }: { app: Explorer; controls?: HTMLDivElement } = $props();
  function tilt(value: number) {
    app.tilt = value;
    app.scene?.orbit.tilt(value);
  }
</script>

<div id="tools">
  <button title="Zoom in" onclick={() => app.scene?.zoom(1.25)}>
    <Plus size={18} />
  </button>
  <button title="Zoom out" onclick={() => app.scene?.zoom(0.8)}>
    <Minus size={18} />
  </button>
  <button
    title="Reset camera"
    onclick={() => app.scene?.reset(app.chasing, app.selected, app.now)}
  >
    <LocateFixed size={18} />
  </button>
</div>
<div
  id="orbit-controls"
  class="panel"
  class:chasing={app.chasing}
  bind:this={controls}
>
  <button
    id="north"
    title="Return to overhead view"
    aria-label="North up. Return to overhead view"
    onclick={() => tilt(0)}
  >
    <svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true">
      <circle cx="16" cy="16" r="15" stroke="var(--line)" fill="none" /><text
        x="16"
        y="10"
        font-size="8"
        text-anchor="middle"
        fill="currentColor"
      >
        N
      </text><path d="M16 12 22 25 16 22 10 25Z" fill="currentColor" />
    </svg>
  </button>
  <span>Tilt</span><input
    id="tilt"
    aria-label="Camera tilt"
    type="range"
    min="0"
    max="70"
    value={app.tilt}
    style:--p={app.tilt / 0.7 + "%"}
    oninput={(e) => tilt(e.currentTarget.valueAsNumber)}
  /><output for="tilt">{app.tilt}°</output>
  <button
    id="frame-route"
    title="Frame route"
    disabled={!app.selected}
    onclick={() => app.frameRoute()}
  >
    <Scan size={18} />Frame route
  </button>
  <button
    id="chase"
    disabled={!app.selected && !app.chasing}
    onclick={() => app.chase(!app.chasing)}
  >
    {#if app.chasing}<X size={18} />Exit chase{:else}<Plane
        size={18}
      />Chase{/if}
  </button>
  <small hidden={app.local && app.compact}>
    {app.local ? "Ground track" : app.chasing ? "Height ×1" : "Height ×60"}
  </small>
</div>
