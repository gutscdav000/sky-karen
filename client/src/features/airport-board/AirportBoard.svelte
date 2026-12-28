<!-- The airport board (F-18): a page over the globe, as a modal dialog. Escape
     closes it natively. -->
<script lang="ts">
  import { Search, X } from "@lucide/svelte";
  import { onMount, untrack } from "svelte";
  import type { Airport } from "../../domain/flight.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import { findAirports } from "../flight-search/airports.ts";
  import { chosen, step } from "../flight-search/combobox.ts";
  import BoardList from "./BoardList.svelte";
  import { AirportBoard } from "./board.svelte.ts";
  import type { BoardRow } from "./board.ts";
  import { coverageText, etaText, otherText, seenText } from "./text.ts";
  let { app }: { app: Explorer } = $props();
  /** Seconds between refreshes, so rows do not move under a finger. */
  const REFRESH_S = 5;
  const board = untrack(() => new AirportBoard(app));
  const airport = $derived(app.board?.airport);
  const view = $derived(board.view);
  // Nothing moves under a finger yet: do not wait for the next refresh.
  const beat = $derived(
    view?.inbound.length ? Math.floor(app.second / REFRESH_S) : app.second,
  );
  $effect(() => {
    void beat;
    void airport;
    void app.held; // new positions after a pause
    untrack(() => board.refresh());
  });

  let query = $state("");
  const found = $derived(findAirports(query));
  /** The option the arrow keys chose; -1 for none, when Enter picks the first. */
  let active = $state(-1);
  const optionId = (i: number) => `board-airport-${i}`;
  let input: HTMLInputElement;
  function pick(port: Airport | undefined) {
    if (!port) return;
    query = "";
    active = -1;
    app.openBoard(port);
  }
  function keydown(e: KeyboardEvent) {
    if (e.isComposing || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    active = step(active, e.key === "ArrowDown" ? 1 : -1, found.length);
    document
      .getElementById(optionId(active))
      ?.scrollIntoView({ block: "nearest" });
  }
  // Phones: the lists fold. Inbound, the board's main list, starts open;
  // the departures start folded, with their count in view.
  let inboundOpen = $state(true);
  let departuresOpen = $state(false);
  let dialog: HTMLDialogElement;
  onMount(() => {
    dialog.showModal();
    if (!airport) input.focus();
    return () => dialog.close(); // gives the focus back
  });
</script>

{#snippet row(r: BoardRow, at: string, detail: string)}
  <li>
    <button data-icao24={r.icao24} onclick={() => board.select(r.icao24)}>
      <span class="line">
        <b>{r.callsign}</b>
        <span class="at">{at}</span>
      </span>
      <span class="line">
        <span>{otherText(r.other)}</span>
        <span>{detail}</span>
      </span>
      {#if r.operator || r.type}
        <span>{[r.operator, r.type].filter(Boolean).join(" · ")}</span>
      {/if}
      {#if r.stale}<span class="old">Stale position</span>{/if}
    </button>
  </li>
{/snippet}

<dialog
  id="board"
  aria-label="Airport board"
  bind:this={dialog}
  onclose={() => app.closeBoard()}
>
  <div class="page">
    <div class="head">
      <h1>
        {#if airport}<b>{airport.code}</b> {airport.city}{:else}Airport board{/if}
      </h1>
      <button
        title="Close"
        aria-label="Close airport board"
        onclick={() => app.closeBoard()}
      >
        <X size={20} />
      </button>
    </div>
    <form
      onsubmit={(e) => {
        e.preventDefault();
        pick(chosen(found, active)?.port);
      }}
    >
      <label>
        <Search size={17} aria-hidden="true" />
        <input
          bind:this={input}
          bind:value={query}
          oninput={() => (active = -1)}
          onkeydown={keydown}
          role="combobox"
          aria-autocomplete="list"
          aria-controls="board-airports"
          aria-expanded={found.length > 0}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          autocomplete="off"
          aria-label="Board airport"
          placeholder={airport
            ? "Change airport: name or code"
            : "Airport name or code"}
        />
      </label>
      {#if found.length}
        <ul
          class="found"
          id="board-airports"
          role="listbox"
          aria-label="Airports"
        >
          {#each found as a, i (a.icao || a.iata)}
            <li role="presentation">
              <button
                type="button"
                id={optionId(i)}
                role="option"
                tabindex="-1"
                aria-selected={active === i}
                onclick={() => pick(a.port)}
              >
                <b>{a.port.code}</b> <span>{a.name}</span>
              </button>
            </li>
          {/each}
        </ul>
      {:else if query.trim().length > 1}
        <p>No airports found</p>
      {/if}
    </form>
    {#if view}
      <div role="status">
        {#each view.notes as note}<p class="old">{note}</p>{/each}
      </div>
      <div class="lists">
        <BoardList
          id="board-inbound"
          title="Inbound"
          count={view.inbound.length}
          collapsible={app.compact}
          bind:open={inboundOpen}
        >
          {#if view.inbound.length}
            <ol>
              {#each view.inbound as r (r.icao24)}
                {@const eta = etaText(r.eta, view.atS)}
                {@render row(r, eta.at, eta.in)}
              {/each}
            </ol>
          {:else}
            <p>No tracked aircraft with a known route to here.</p>
          {/if}
        </BoardList>
        <BoardList
          id="board-departures"
          title="Observed departures"
          count={view.departures.length}
          collapsible={app.compact}
          bind:open={departuresOpen}
        >
          {#if view.departures.length}
            <ol>
              {#each view.departures as r (r.icao24)}
                {@const seen = seenText(r.seen)}
                {@render row(r, seen.at, seen.how)}
              {/each}
            </ol>
          {:else}
            <p>None seen since you opened this board.</p>
          {/if}
        </BoardList>
      </div>
      <div class="about">
        {#each coverageText(view) as text}<p>{text}</p>{/each}
        <p>
          Live tracking, not a flight schedule. ETAs are our own estimates from
          distance and speed: an aircraft that has to hold lands later.
          Positions are about {Math.round(view.behindS)} s behind real time.
        </p>
      </div>
    {:else if !airport}
      <p>Pick an airport to see the aircraft on their way to it.</p>
    {/if}
  </div>
</dialog>

<style>
  dialog {
    width: 100vw;
    height: 100dvh;
    max-width: none;
    max-height: none;
    margin: 0;
    padding: 0;
    border: 0;
    color: #f6faff;
    background: #0b1626;
    overflow-y: auto;
    overscroll-behavior: contain;
    font-size: 13px;
  }
  .page {
    max-width: 1000px;
    margin: 0 auto;
    padding: 18px max(16px, env(safe-area-inset-right))
      max(24px, env(safe-area-inset-bottom))
      max(16px, env(safe-area-inset-left));
  }
  .head,
  .line {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
  }
  .head {
    align-items: center;
  }
  .head button {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
  }
  h1 {
    margin: 0;
    font-size: 22px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  h1 b,
  .at,
  .found b {
    color: var(--accent);
  }
  form {
    position: relative;
    margin: 10px 0 14px;
  }
  label {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 11px;
  }
  label:focus-within {
    border-color: var(--accent);
  }
  input {
    flex: 1;
    min-width: 0;
    height: 44px;
    /* Smaller text makes iOS zoom in. */
    font-size: 16px;
    color: inherit;
    background: none;
    border: 0;
    outline: 0;
  }
  p {
    margin: 6px 0;
    line-height: 1.45;
    color: var(--muted);
  }
  p.old,
  .old {
    color: #ffd38a;
  }
  .lists {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 28px;
  }
  ol,
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li + li {
    border-top: 1px solid var(--line);
  }
  li button {
    width: 100%;
    height: auto;
    min-height: 44px;
    display: grid;
    justify-content: stretch;
    gap: 3px;
    padding: 9px 6px;
    text-align: left;
    border-radius: 9px;
    color: var(--muted);
  }
  li button:hover {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  .found [aria-selected="true"] {
    color: var(--accent);
    background: #83a9ca1f;
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .found button {
    display: flex;
    justify-content: flex-start;
    align-items: center;
    gap: 10px;
  }
  li .line b {
    color: #f6faff;
    font-size: 15px;
  }
  .at {
    font: 12px var(--mono);
    white-space: nowrap;
  }
  .about {
    margin-top: 16px;
    font-size: 12px;
  }
  /* The compact layout of src/compact.ts: one list under the other, each
     folds (BoardList). */
  @media (max-width: 759px), (max-height: 550px) {
    .lists {
      grid-template-columns: 1fr;
      gap: 14px;
    }
  }
  /* Side by side: the page fills the window and each list scrolls on its
     own, so no row needs the page to scroll. A window too short for that
     still scrolls the page. */
  @media (min-width: 760px) and (min-height: 551px) {
    .page {
      box-sizing: border-box;
      height: 100%;
      display: flex;
      flex-direction: column;
    }
    .page > * {
      flex-shrink: 0;
    }
    .page > .lists {
      flex: 1 1 0;
      min-height: 200px;
      grid-template-rows: minmax(0, 1fr);
    }
  }
</style>
