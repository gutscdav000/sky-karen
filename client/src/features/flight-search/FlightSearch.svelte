<!-- The search: an ARIA combobox. The focus stays in the input; the arrow
     keys move the active option, Enter picks it (or the first result). -->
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
  let airportsOnly = $state(false);
  export function openAirports() {
    airportsOnly = true;
    query = app.activeAirport?.code ?? "";
    search?.focus();
    search?.select();
  }
  let focused = $state(false);
  // Rebuilt only when the filtered flights or the loaded details change, and
  // only while the search is in use: a live feed holds thousands of flights.
  const index = $derived.by(() => {
    void app.detailsLoaded;
    return buildIndex(app.filteredFlights, app.loadedDetails);
  });
  const matches = $derived(
    focused && !airportsOnly ? findFlights(index, query) : [],
  );
  const airports = $derived(focused ? findAirports(query) : []);
  /** The results in display order, with the id of each option. */
  const options = $derived([
    ...airports.map((a) => ({
      id: `result-airport-${a.icao || a.iata}`,
      value: a.port as Flight | Airport,
    })),
    ...matches.map((f) => ({
      id: `result-${f.icao24}`,
      value: f as Flight | Airport,
    })),
  ]);
  // By id, so the active option survives a live update of the list.
  let activeId = $state<string>();
  const active = $derived(options.findIndex((o) => o.id === activeId));
  function move(step: 1 | -1) {
    const n = options.length;
    if (!n) return;
    const next = active < 0 ? (step > 0 ? 0 : n - 1) : (active + step + n) % n;
    activeId = options[next].id;
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }
  function keydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    }
    const choice = options[Math.max(active, 0)];
    if (e.key === "Enter" && choice && app.scene) pick(choice.value);
    if (e.key === "Escape") search?.blur();
  }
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
  onfocusout={(e) => {
    focused = !!searchPanel?.contains(e.relatedTarget as Node | null);
    if (focused) return;
    activeId = undefined;
    if (airportsOnly) {
      airportsOnly = false;
      query = "";
    }
  }}
>
  <label>
    <span id="lens"><Search size={18} /></span>
    <input
      bind:this={search}
      bind:value={query}
      role="combobox"
      aria-autocomplete="list"
      aria-controls="results-list"
      aria-expanded={focused && options.length > 0}
      aria-activedescendant={active >= 0 ? activeId : undefined}
      autocomplete="off"
      placeholder={airportsOnly
        ? "Airport name or code"
        : app.compact
          ? "Search"
          : "Search flights or airports"}
      aria-label={airportsOnly
        ? "Search airports"
        : "Search flights or airports"}
      oninput={() => (activeId = undefined)}
      onkeydown={keydown}
    /><kbd>/</kbd>
  </label>
  <div id="results">
    <!-- Keep the focus in the input, so the list stays while clicking. -->
    <div
      id="results-list"
      role="listbox"
      tabindex="-1"
      aria-label="Search results"
      onmousedown={(e) => e.preventDefault()}
    >
      {#if airports.length}
        <small role="presentation">Airports</small>
        {#each airports as a, i (options[i].id)}
          <button
            id={options[i].id}
            role="option"
            tabindex="-1"
            aria-selected={active === i}
            class="airport-result"
            disabled={!app.scene}
            onclick={() => pick(a.port)}
          >
            <b>{a.port.code}</b><span>{a.name}</span>
          </button>
        {/each}
        {#if matches.length}<small role="presentation">Flights</small>{/if}
      {/if}
      {#each matches as f (f.icao24)}
        {@const id = `result-${f.icao24}`}
        <button
          {id}
          role="option"
          tabindex="-1"
          aria-selected={activeId === id}
          onclick={() => pick(f)}
        >
          <b>{f.callsign}</b>
          {f.route ? `${f.route.from.code} → ${f.route.to.code}` : ""}
        </button>
      {/each}
    </div>
    {#if !options.length}<p>
        {airportsOnly
          ? query.trim().length < 2
            ? "Enter a city, airport name or code"
            : "No airports found"
          : "No flights or airports found"}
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
  #results [aria-selected="true"] {
    color: var(--accent);
    background: #83a9ca1f;
    outline: 2px solid var(--accent);
    outline-offset: -2px;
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
