<!--
  The alerts of new emergency squawks (F-22), over the top of the screen until
  dismissed. Those of the first load hide on their own after 4 s. A phone
  shows the newest one and counts the others.
-->
<script lang="ts">
  import { TriangleAlert, Volume2, VolumeX, X } from "@lucide/svelte";
  import { EMERGENCIES, REPORTED_ONLY } from "../../domain/emergency.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import type { Emergencies } from "./emergencies.svelte.ts";
  let { app, emergencies }: { app: Explorer; emergencies: Emergencies } =
    $props();
  const alerts = $derived(emergencies.alerts);
  const shown = $derived(alerts.slice(0, app.compact ? 1 : 3));
  const { chime } = $derived(emergencies);
</script>

<!-- Always present: screen readers announce what appears inside it. -->
<div id="emergency-alerts" role="status" aria-live="assertive">
  {#each shown as { flight, code } (flight.icao24 + code)}
    <div class="alert" data-icao24={flight.icao24}>
      <button
        class="pick"
        title="Show {flight.callsign}"
        onclick={() => emergencies.select(flight.icao24)}
      >
        <TriangleAlert size={20} aria-hidden="true" />
        <span>
          <b>{flight.callsign} · {code}</b>
          <span>{EMERGENCIES[code].name}</span>
        </span>
      </button>
      <button
        class="icon"
        title="Dismiss"
        aria-label="Dismiss the alert for {flight.callsign}"
        onclick={() => emergencies.dismiss(flight.icao24)}
      >
        <X size={18} />
      </button>
    </div>
  {/each}
  {#if shown.length}
    <div class="foot">
      <span>
        {#if alerts.length > shown.length}
          <b class="more">{alerts.length - shown.length} more.</b>
        {/if}
        {REPORTED_ONLY}
      </span>
      {#if alerts.length > 1}
        <button onclick={() => emergencies.dismissAll()}>Dismiss all</button>
      {/if}
      <button
        class="icon"
        title={chime.muted ? "Unmute" : "Mute"}
        aria-label={chime.muted ? "Unmute" : "Mute"}
        onclick={() => chime.setMuted(!chime.muted)}
      >
        {#if chime.muted}<VolumeX size={18} />{:else}<Volume2 size={18} />{/if}
      </button>
    </div>
  {/if}
</div>

<style>
  #emergency-alerts {
    position: fixed;
    z-index: 10;
    top: 8px;
    left: 50%;
    translate: -50% 0;
    width: min(400px, calc(100vw - 20px));
    border-radius: 14px;
    background: #2a0f16f5;
    box-shadow: 0 8px 32px #0008;
    font-size: 13px;
  }
  #emergency-alerts:has(.alert) {
    border: 1px solid var(--emergency);
  }
  .alert,
  .foot {
    display: flex;
    align-items: center;
    padding: 0 4px;
  }
  .alert + .alert {
    border-top: 1px solid var(--line);
  }
  .pick {
    flex: 1;
    min-width: 0;
    height: 48px;
    justify-content: flex-start;
    gap: 10px;
    padding: 0 8px;
    text-align: left;
  }
  .pick :global(svg) {
    flex: none;
    color: var(--emergency);
  }
  .pick span {
    display: block;
    line-height: 1.35;
  }
  .foot {
    gap: 4px;
    padding-left: 12px;
    border-top: 1px solid var(--line);
    color: #d5c3c8;
    font-size: 11px;
  }
  .foot > span {
    flex: 1;
  }
  .foot button:not(.icon) {
    width: auto;
    height: 44px;
    padding: 0 8px;
    font-size: 12px;
    font-weight: 700;
  }
  .icon {
    flex: none;
    width: 44px;
    height: 44px;
  }
</style>
