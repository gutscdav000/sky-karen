<!--
  The flight filters (F-23): a bar with the shown / total count, and a panel
  with the quick categories and the advanced filters.
-->
<script lang="ts">
  import {
    ChartNoAxesColumn,
    RotateCcw,
    SlidersHorizontal,
  } from "@lucide/svelte";
  import { CATEGORIES } from "../../domain/category.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import FilterText from "./FilterText.svelte";
  import {
    ALTITUDE_BANDS,
    SPEED_BANDS,
    categoryCounts,
    countActive,
    toggled,
  } from "./filter.ts";
  let {
    app,
    onstats,
  }: {
    app: Explorer;
    /** Opens the statistics (F-24); without it, there is no button. */
    onstats?: () => void;
  } = $props();
  let open = $state(false);
  /** The advanced filters scan the fleet for values: only while shown. */
  let advanced = $state(false);
  let toggle: HTMLButtonElement;
  const count = $derived(app.aircraftCount);
  const active = $derived(countActive(app.filters));
  // Counted only while the panel is open.
  const counts = $derived(categoryCounts(app.flights));
  function escape(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    // Not also the way out of chase or flight mode.
    e.stopPropagation();
    open = false;
    toggle.focus();
  }
  function reset() {
    app.resetFilters();
    // The button is about to go: keep the keyboard focus here.
    toggle.focus();
  }
</script>

<!-- One group of on/off choices. -->
{#snippet bands(
  dimension: "altitude" | "speed",
  title: string,
  list: typeof ALTITUDE_BANDS,
)}
  <fieldset>
    <legend>{title}</legend>
    {#each list as band (band.id)}
      <button
        class="chip"
        aria-pressed={app.filters[dimension].includes(band.id)}
        onclick={() => app.setFilters(toggled(app.filters, dimension, band.id))}
      >
        {band.label}
      </button>
    {/each}
  </fieldset>
{/snippet}

<div id="filters">
  <div class="bar panel">
    <button
      id="filter-toggle"
      bind:this={toggle}
      aria-expanded={open}
      aria-controls={open ? "filter-panel" : undefined}
      onclick={() => (open = !open)}
      onkeydown={(e) => open && escape(e)}
    >
      <SlidersHorizontal size={16} aria-hidden="true" />
      Filters{#if active}<b>{active}</b>{/if}
    </button>
    <output id="filter-count" class:active for="filter-toggle">
      {count.shown.toLocaleString("en-US")} / {count.total.toLocaleString(
        "en-US",
      )}
      <span>aircraft</span>
    </output>
    {#if active}
      <button
        id="filter-reset"
        title="Reset filters"
        aria-label="Reset filters"
        onclick={reset}
      >
        <RotateCcw size={16} aria-hidden="true" />
      </button>
    {/if}
    {#if onstats}
      <button
        id="stats-toggle"
        title="Statistics"
        aria-label="Statistics"
        aria-haspopup="dialog"
        onclick={onstats}
      >
        <ChartNoAxesColumn size={16} aria-hidden="true" />
      </button>
    {/if}
  </div>
  {#if open}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      id="filter-panel"
      class="panel"
      role="group"
      aria-label="Flight filters"
      onkeydown={escape}
    >
      <fieldset>
        <legend>Category</legend>
        {#each CATEGORIES as { id, label } (id)}
          <button
            class="chip"
            aria-pressed={app.filters.category.includes(id)}
            onclick={() => app.setFilters(toggled(app.filters, "category", id))}
          >
            {label} <small>{counts.get(id) ?? 0}</small>
          </button>
        {/each}
      </fieldset>
      <details bind:open={advanced}>
        <summary>Advanced filters</summary>
        {#if advanced}
          <FilterText
            {app}
            dimension="operator"
            label="Operator"
            hint="DLH or Lufthansa"
            suggest
          />
          <FilterText
            {app}
            dimension="type"
            label="Aircraft type"
            hint="A388"
            suggest
          />
          <FilterText
            {app}
            dimension="registration"
            label="Registration"
            hint="N123AB"
          />
          <FilterText {app} dimension="callsign" label="Callsign" hint="DLH4" />
          <FilterText
            {app}
            dimension="origin"
            label="Origin"
            hint="FRA or EDDF"
            suggest
          />
          <FilterText
            {app}
            dimension="destination"
            label="Destination"
            hint="JFK or KJFK"
            suggest
          />
          {@render bands("altitude", "Altitude", ALTITUDE_BANDS)}
          {@render bands("speed", "Ground speed", SPEED_BANDS)}
          <p>
            The live feed sends no registrations. They are known for US aircraft
            and for aircraft whose details you opened.
          </p>
        {/if}
      </details>
    </div>
  {/if}
</div>

<style>
  #filters {
    margin-bottom: 16px;
    /* Above the details card. */
    z-index: 1;
  }
  .panel {
    position: relative;
    border-radius: 13px;
  }
  .bar {
    display: flex;
    align-items: center;
    padding: 4px;
    font-size: 13px;
  }
  #filter-toggle {
    width: auto;
    gap: 8px;
    padding: 0 10px;
    font-weight: 600;
  }
  #filter-toggle b {
    min-width: 18px;
    padding: 0 5px;
    border-radius: 9px;
    font: 700 11px/18px var(--mono);
    background: var(--accent);
    color: #061320;
  }
  output {
    margin-left: auto;
    padding: 0 10px;
    font: 12px var(--mono);
    color: var(--muted);
    white-space: nowrap;
  }
  output.active,
  #filter-reset {
    color: var(--accent);
  }
  #filter-panel {
    margin-top: 6px;
    padding: 12px;
  }
  fieldset {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0;
    border: 0;
  }
  details fieldset {
    margin-top: 14px;
  }
  legend {
    padding: 0 0 6px;
    font-size: 12px;
    color: var(--muted);
  }
  summary {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  p {
    margin: 14px 0 0;
    font-size: 12px;
    color: var(--muted);
  }
  #filter-panel :global(.chip) {
    width: auto;
    height: 32px;
    gap: 6px;
    padding: 0 10px;
    border: 1px solid var(--line);
    font-size: 12px;
    font-weight: 600;
  }
  #filter-panel :global(.chip small) {
    margin: 0;
    font: 11px var(--mono);
  }
  #filter-panel :global(.chip[aria-pressed="true"]) {
    border-color: var(--accent);
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  @media (max-width: 759px), (max-height: 550px) {
    #filters {
      width: max-content;
      max-width: 100%;
      margin: 6px 0 0;
    }
    #filter-toggle,
    #filter-reset,
    #stats-toggle {
      height: 40px;
      min-width: 40px;
    }
    .bar {
      padding: 1px;
    }
    output span {
      display: none;
    }
    /* A sheet over the map, from below the bar to the bottom edge. */
    #filter-panel {
      position: fixed;
      inset: 154px 10px auto;
      max-height: calc(100dvh - 164px);
      margin: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      background: #0b1626;
    }
    #filter-panel :global(.chip) {
      height: 44px;
      padding: 0 12px;
    }
  }
  /* Landscape phones: beside the narrow left column. */
  @media (max-height: 550px) and (min-width: 560px) {
    #filters {
      width: 100%;
    }
    #filter-panel {
      inset: 58px 10px auto 210px;
      max-height: calc(100dvh - 68px);
    }
  }
</style>
