<script lang="ts">
  import CreditList from "./CreditList.svelte";
  import { ChevronDown, History, X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  import { credits, traceView } from "./view.ts";
  let {
    app,
    shown = true,
    collapsible = false,
    expanded = true,
    ontoggle,
  }: {
    app: Explorer;
    /** False hides the panel (the compact flight mode toggle). */
    shown?: boolean;
    /**
     * True on compact screens: the head is a button that collapses the panel
     * to a one-line chip, or expands it.
     */
    collapsible?: boolean;
    /** While collapsible: false shows only the chip. */
    expanded?: boolean;
    /** A tap on the chip, to collapse or expand. */
    ontoggle?: () => void;
  } = $props();
  const open = $derived(!collapsible || expanded);
  const mode = $derived(app.mode.kind === "flight" ? app.mode : undefined);
  const trace = $derived(
    app.trace && app.trace.icao24 === mode?.icao24 ? app.trace : undefined,
  );
  const view = $derived(trace ? traceView(trace) : undefined);
  const callsign = $derived(
    app.flights.find((f) => f.icao24 === mode?.icao24)?.callsign,
  );
  const label = $derived(callsign?.trim() || mode?.icao24);
</script>

{#if mode}
  <div
    id="flight"
    class="panel"
    class:collapsible
    class:open
    role="region"
    aria-label="Flight history"
    hidden={!shown}
    {@attach (el) => el.scrollIntoView({ block: "nearest" })}
  >
    {#if collapsible}
      <div class="chip">
        <button
          id="history-toggle"
          class="head"
          title={open ? "Collapse flight history" : "Expand flight history"}
          aria-expanded={open}
          aria-controls="flight-body"
          onclick={ontoggle}
        >
          <History size={16} />
          <strong>
            <span class="word">History ·</span>
            <code>{label}</code>
          </strong>
          <ChevronDown size={16} class="chevron" />
        </button>
        <button
          id="exit-flight"
          title="Exit flight history"
          aria-label="Exit flight history"
          onclick={() => app.untrack()}
        >
          <X size={18} />
        </button>
      </div>
    {:else}
      <div class="head">
        <History size={18} />
        <strong>Flight history · <code>{label}</code></strong>
        <button
          id="untrack"
          title="Back to live"
          aria-label="Back to live"
          onclick={() => app.untrack()}
        >
          <X size={18} />
        </button>
      </div>
    {/if}
    <div id="flight-body" inert={!open}>
      <div>
        {#if view}
          <p id="trace-state" class={view.kind} role="status">{view.text}</p>
          {#if view.kind === "found"}
            <p id="trace-span">{view.span}</p>
            {#if view.ongoing}<p class="note">{view.ongoing}</p>{/if}
            {#if view.stale}<p id="trace-stale" class="warn">
                {view.stale}
              </p>{/if}
          {:else if view.kind === "unavailable"}
            <p class="note">{view.detail}</p>
            <button class="text" onclick={() => app.loadTrace()}>Retry</button>
          {/if}
        {/if}
        {#if app.traceAttribution.length}
          <p id="trace-credit" class="note">
            Flight history:{" "}<CreditList
              list={credits(app.traceAttribution)}
            />
          </p>
        {/if}
        {#if !collapsible}
          <button id="back-live" class="text" onclick={() => app.untrack()}>
            Back to live
          </button>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  #flight {
    margin-top: 10px;
    padding: 14px 16px;
    border-radius: 13px;
    font-size: 13px;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--accent);
  }
  .head strong {
    color: var(--text, inherit);
    font-size: 13px;
  }
  .head button {
    margin-left: auto;
    width: 26px;
    height: 26px;
    color: var(--muted);
  }
  p {
    margin: 8px 0 0;
  }
  #trace-span,
  code {
    font-family: var(--mono);
    font-size: 12px;
  }
  .note {
    color: var(--muted);
    font-size: 12px;
  }
  .note :global(a) {
    color: inherit;
  }
  .warn,
  .unavailable {
    color: #ffc16a;
  }
  .none,
  .loading {
    color: var(--muted);
  }
  button.text {
    width: auto;
    height: 30px;
    margin-top: 10px;
    margin-right: 6px;
    padding: 0 12px;
    border: 1px solid var(--line);
    font-size: 12px;
    font-weight: 700;
  }
  /* The body folds away with its height: a grid row from 1fr to 0fr. While
     folded it is invisible and inert, so neither eyes nor keys reach it. */
  #flight-body {
    display: grid;
    grid-template-rows: 1fr;
    transition:
      grid-template-rows 0.2s ease,
      visibility 0.2s;
  }
  #flight-body > div {
    min-height: 0;
    overflow: hidden;
  }
  #flight:not(.open) #flight-body {
    grid-template-rows: 0fr;
    visibility: hidden;
  }
  /* Compact screens: a one-line chip, the whole of it a button, that expands
     into a tighter version of the panel. */
  #flight.collapsible {
    padding: 0 12px 10px;
    border-radius: 12px;
    transition: padding 0.2s ease;
  }
  /* The folded body must not widen the chip. */
  .collapsible #flight-body {
    contain: inline-size;
  }
  #flight.collapsible:not(.open) {
    width: fit-content;
    max-width: 100%;
    padding: 0 4px;
    border-radius: 22px;
  }
  .chip {
    display: flex;
    align-items: center;
  }
  #exit-flight {
    flex: none;
    width: 44px;
    height: 44px;
    border-left: 1px solid var(--line);
    border-radius: 0;
  }
  button.head {
    flex: 1;
    width: auto;
    min-width: 0;
    height: 44px;
    justify-content: flex-start;
    gap: 6px;
    padding: 0 6px;
    font: inherit;
    color: var(--accent);
  }
  button.head strong {
    display: block;
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  button.head :global(.chevron) {
    flex: none;
    margin-left: auto;
    color: var(--muted);
    transition: transform 0.2s ease;
  }
  .open button.head :global(.chevron) {
    transform: rotate(180deg);
  }
  /* Landscape phones: the column is narrow. The icon says it is the history. */
  @media (max-height: 550px) and (min-width: 560px) {
    .word {
      display: none;
    }
  }
  .collapsible p {
    margin-top: 3px;
  }
  .collapsible p:first-child {
    margin-top: 0;
  }
  .collapsible #trace-span,
  .collapsible .note {
    font-size: 11px;
  }
  .collapsible #trace-credit {
    font-size: 10px;
  }
  .collapsible button.text {
    height: 32px;
    margin-top: 6px;
  }
  @media (prefers-reduced-motion: reduce) {
    #flight,
    #flight-body,
    button.head :global(.chevron) {
      transition: none;
    }
  }
</style>
