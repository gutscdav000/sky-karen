<script lang="ts">
  import { History, X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  import { credits, traceView } from "./view.ts";
  let { app }: { app: Explorer } = $props();
  const mode = $derived(app.mode.kind === "flight" ? app.mode : undefined);
  const trace = $derived(
    app.trace && app.trace.icao24 === mode?.icao24 ? app.trace : undefined,
  );
  const view = $derived(trace ? traceView(trace) : undefined);
  const callsign = $derived(
    app.flights.find((f) => f.icao24 === mode?.icao24)?.callsign,
  );
</script>

{#if mode}
  <div id="flight" class="panel" role="region" aria-label="Flight history">
    <div class="head">
      <History size={18} />
      <strong>
        Flight history · <code>{callsign?.trim() || mode.icao24}</code>
      </strong>
      <button
        id="untrack"
        title="Back to live"
        aria-label="Back to live"
        onclick={() => app.untrack()}
      >
        <X size={18} />
      </button>
    </div>
    {#if view}
      <p id="trace-state" class={view.kind} role="status">{view.text}</p>
      {#if view.kind === "found"}
        <p id="trace-span">{view.span}</p>
        {#if view.ongoing}<p class="note">{view.ongoing}</p>{/if}
        {#if view.stale}<p id="trace-stale" class="warn">{view.stale}</p>{/if}
      {:else if view.kind === "unavailable"}
        <p class="note">{view.detail}</p>
        <button class="text" onclick={() => app.loadTrace()}>Retry</button>
      {/if}
    {/if}
    {#if app.traceAttribution.length}
      <p id="trace-credit" class="note">
        Flight history:
        {#each credits(app.traceAttribution) as c, i}{#if i > 0}
            ·
          {/if}{#if c.href}<a href={c.href} target="_blank" rel="noreferrer">
              {c.name}
            </a>{:else}{c.name}{/if}{#if c.license}
            (<a href={c.license.href} target="_blank" rel="noreferrer">
              {c.license.name}
            </a>){/if}{/each}
      </p>
    {/if}
    <button id="back-live" class="text" onclick={() => app.untrack()}>
      Back to live
    </button>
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
  .note a {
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
</style>
