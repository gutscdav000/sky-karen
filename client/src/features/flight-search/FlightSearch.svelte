<script lang="ts">
  import { Search } from "@lucide/svelte";
  import type { Flight } from "../../data.ts";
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
  function pick(f: Flight) {
    query = "";
    search?.focus();
    search?.blur();
    app.select(f);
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
        if (e.key === "Enter" && matches[0]) pick(matches[0]);
        if (e.key === "Escape") search?.blur();
      }}
    /><kbd>/</kbd>
  </label>
  <div id="results">
    {#each matches as f (f.icao24)}
      <!-- Keep the focus in the input, so the list stays while clicking. -->
      <button onmousedown={(e) => e.preventDefault()} onclick={() => pick(f)}>
        <b>{f.callsign}</b>
        {f.route ? `${f.route.from.code} → ${f.route.to.code}` : ""}
      </button>
    {:else}<p>No flights found</p>{/each}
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
</style>
