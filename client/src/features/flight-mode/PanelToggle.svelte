<script lang="ts">
  import { History, Info, Radio } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  import type { FlightPanels } from "./panels.svelte.ts";
  let { app, panels }: { app: Explorer; panels: FlightPanels } = $props();
</script>

<!-- Compact flight mode only: one of the two panels at a time, and the way
     back to live even while the flight history (with its own button) is hidden. -->
<div id="panel-toggle" role="group" aria-label="Flight panels">
  <button
    id="show-info"
    title="Flight information"
    aria-label="Info"
    aria-pressed={panels.shown === "info"}
    onclick={() => panels.tap("info")}
  >
    <Info size={18} /><span>Info</span>
  </button>
  <button
    id="show-history"
    title="Flight history"
    aria-label="History"
    aria-pressed={panels.shown === "history"}
    onclick={() => panels.tap("history")}
  >
    <History size={18} /><span>History</span>
  </button>
  <button
    id="toggle-live"
    title="Back to live"
    aria-label="Back to live"
    onclick={() => app.untrack()}
  >
    <Radio size={18} /><span>Live</span>
  </button>
</div>

<style>
  #panel-toggle {
    display: flex;
    gap: 4px;
    margin-left: auto;
  }
  button {
    width: auto;
    min-width: 44px;
    height: 44px;
    gap: 5px;
    padding: 0 9px;
    border: 1px solid var(--line);
    font-size: 12px;
    font-weight: 700;
    color: var(--muted);
  }
  button[aria-pressed="true"] {
    color: var(--accent);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  #toggle-live {
    color: var(--accent);
  }
  @media (max-width: 370px) {
    button {
      padding: 0;
    }
    span {
      display: none;
    }
  }
</style>
