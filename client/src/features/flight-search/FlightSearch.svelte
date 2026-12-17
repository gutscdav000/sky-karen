<script lang="ts">
  import { Search } from "@lucide/svelte";
  import type { Flight } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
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
  const matches = $derived(
    app.flights.filter((f) =>
      [
        f.callsign,
        f.route?.from.code,
        f.route?.to.code,
        f.route?.from.city,
        f.route?.to.city,
        f.meta?.airline,
      ].some((s) => s?.toLowerCase().includes(query.trim().toLowerCase())),
    ),
  );
  function pick(f: Flight) {
    query = "";
    search?.focus();
    search?.blur();
    app.select(f);
  }
</script>

<div bind:this={searchPanel} class="search panel">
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
      <button onclick={() => pick(f)}>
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
