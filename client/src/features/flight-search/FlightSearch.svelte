<script lang="ts">
  import { Search } from "@lucide/svelte";
  import { findAirports } from "./airports.ts";
  import type { Airport, Flight } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import { buildIndex, findFlights } from "./match.ts";
  let {
    app,
    search = $bindable(),
    searchPanel = $bindable(),
  }: {
    app: Explorer;
    search?: HTMLInputElement;
    searchPanel?: HTMLDivElement;
  } = $props();
  let query = $state("");
  let focused = $state(false);
  // Rebuilt only when the flight list or the loaded details change, and only
  // while the search is in use: a live feed holds thousands of flights.
  const index = $derived.by(() => {
    app.detailsLoaded;
    return buildIndex(app.flights, (id) => app.source.loadedDetails?.(id));
  });
  const matches = $derived(focused ? findFlights(index, query) : []);
  const airports = $derived(focused ? findAirports(query) : []);
  function pick(f: Flight | Airport) {
    query = "";
    search?.focus();
    search?.blur();
    if ("point" in f) app.visitAirport(f);
    else app.select(f);
  }
</script>

<div
  bind:this={searchPanel}
  class="search panel"
  onfocusin={() => (focused = true)}
  onfocusout={(e) =>
    (focused = !!searchPanel?.contains(e.relatedTarget as Node | null))}
>
  <label>
    <span id="lens"><Search size={18} /></span>
    <input
      bind:this={search}
      bind:value={query}
      placeholder={app.compact ? "Search" : "Search flights or airports"}
      aria-label="Search flights or airports"
      onkeydown={(e) => {
        const first = airports[0]?.port ?? matches[0];
        if (e.key === "Enter" && first && app.scene) pick(first);
        if (e.key === "Escape") search?.blur();
      }}
    /><kbd>/</kbd>
  </label>
  <div id="results">
    {#if airports.length}
      <small>Airports</small>
      {#each airports as a}
        <button
          class="airport-result"
          disabled={!app.scene}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => pick(a.port)}
        >
          <b>{a.port.code}</b><span>{a.name}</span>
        </button>
      {/each}
      {#if matches.length}<small>Flights</small>{/if}
    {/if}
    {#each matches as f (f.icao24)}
      <!-- Keep the focus in the input, so the list stays while clicking. -->
      <button onmousedown={(e) => e.preventDefault()} onclick={() => pick(f)}>
        <b>{f.callsign}</b>
        {f.route ? `${f.route.from.code} → ${f.route.to.code}` : ""}
      </button>
    {/each}
    {#if !matches.length && !airports.length}<p>
        No flights or airports found
      </p>{/if}
  </div>
</div>

<style>
  #results {
    display: none;
    overflow: auto;
    max-height: 46vh;
    border-top: 1px solid var(--line);
    padding: 8px;
  }
  .search:focus-within #results {
    display: block;
  }
  #results .airport-result {
    height: auto;
    min-height: 44px;
    gap: 10px;
    text-align: left;
  }
  .airport-result b,
  #results small {
    color: var(--accent);
  }
  .airport-result span {
    flex: 1;
    overflow-wrap: anywhere;
  }
</style>
