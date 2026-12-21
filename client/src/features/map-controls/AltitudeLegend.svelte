<script lang="ts">
  // What the colours of a trail mean. Large screens only: on compact
  // (mobile) layouts there is no room, so it is not rendered at all.
  import type { Explorer } from "../../state/explorer.svelte";
  import {
    ALTITUDE_STOPS,
    GROUND_COLOR,
    altitudeGradient,
    cssColor,
  } from "../../rendering/trace/path.ts";
  let { app }: { app: Explorer } = $props();
  const gradient = altitudeGradient();
  // Each stop's label, under its place on the bar.
  const top = ALTITUDE_STOPS[ALTITUDE_STOPS.length - 1][0];
  const ticks = ALTITUDE_STOPS.map(([ft]) => ({
    label: ft === 0 ? "0" : `${ft / 1000}k`,
    left: `${(ft / top) * 100}%`,
  }));
</script>

{#if !app.compact && app.altitudeTrail}
  <figure
    id="altitude-legend"
    class="panel"
    aria-label="Trail colour by altitude"
  >
    <figcaption>Trail altitude <small>ft</small></figcaption>
    <div class="bar" style:background={gradient}></div>
    <div class="ticks">
      {#each ticks as tick}<span style:left={tick.left}>
          {tick.label}
        </span>{/each}
    </div>
    <div class="ground">
      <i style:background={cssColor(GROUND_COLOR)}></i>On ground or unknown
    </div>
  </figure>
{/if}

<style>
  #altitude-legend {
    top: 160px;
    right: var(--pad);
    width: 196px;
    margin: 0;
    padding: 10px 12px;
    border-radius: 13px;
    z-index: 2;
    pointer-events: none;
    font-size: 12px;
  }
  figcaption {
    font-weight: 650;
    margin-bottom: 7px;
  }
  figcaption small {
    display: inline;
    margin-left: 3px;
    color: var(--muted);
    font: 11px var(--mono);
  }
  .bar {
    height: 6px;
    border-radius: 3px;
  }
  .ticks {
    position: relative;
    height: 14px;
    margin-top: 4px;
    color: var(--muted);
    font: 11px var(--mono);
  }
  .ticks span {
    position: absolute;
    transform: translateX(-50%);
  }
  .ticks span:first-child {
    transform: none;
  }
  .ticks span:last-child {
    transform: translateX(-100%);
  }
  .ground {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
    color: var(--muted);
    font-size: 11px;
  }
  .ground i {
    width: 14px;
    height: 3px;
    border-radius: 2px;
  }
  @media (max-width: 970px) {
    #altitude-legend {
      top: 136px;
    }
  }
</style>
