<!--
  The takeoffs and landings of followed aircraft (F-21), over the top of the
  screen until dismissed. A phone shows the newest one and counts the others.
-->
<script lang="ts">
  import { PlaneLanding, PlaneTakeoff, X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  import type { FollowAlert, Follows } from "./follows.svelte.ts";
  let { app, follows }: { app: Explorer; follows: Follows } = $props();
  const shown = $derived(follows.alerts.slice(0, app.compact ? 1 : 3));
  const more = $derived(follows.alerts.length - shown.length);
  const what = ({ kind, airport }: FollowAlert) =>
    kind === "landing"
      ? `landed ${airport ? "at " + airport.code : "· airport unknown"}`
      : `took off ${airport ? "from " + airport.code : "· airport unknown"}`;
  const utc = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);
</script>

<!-- Always present: screen readers announce what appears inside it. -->
<div id="follow-alerts" role="status" aria-live="polite">
  {#each shown as alert (alert.id)}
    <div class="alert" data-icao24={alert.icao24}>
      <button
        class="pick"
        title="Show {alert.callsign}"
        onclick={() => follows.select(alert.icao24)}
      >
        {#if alert.kind === "landing"}
          <PlaneLanding size={20} aria-hidden="true" />
        {:else}
          <PlaneTakeoff size={20} aria-hidden="true" />
        {/if}
        <span>
          <b>{alert.callsign} {what(alert)}</b>
          <span class="when">
            {alert.airport?.city ?? "Followed aircraft"} · seen {utc(alert.t)} UTC
          </span>
        </span>
      </button>
      <button
        class="icon"
        title="Dismiss"
        aria-label="Dismiss the notification for {alert.callsign}"
        onclick={() => follows.dismiss(alert.id)}
      >
        <X size={18} />
      </button>
    </div>
  {/each}
  {#if more > 0}
    <div class="foot">
      <span>{more} more.</span>
      <button onclick={() => follows.dismissAll()}>Dismiss all</button>
    </div>
  {/if}
</div>

<style>
  #follow-alerts {
    border-radius: 14px;
    background: #0b1626f5;
    box-shadow: 0 8px 32px #0008;
    font-size: 13px;
    pointer-events: auto;
  }
  #follow-alerts:has(.alert) {
    border: 1px solid var(--accent);
  }
  .alert,
  .foot {
    display: flex;
    align-items: center;
    padding: 0 4px;
  }
  .alert + .alert,
  .foot {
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
    color: var(--accent);
  }
  .pick span {
    display: block;
    line-height: 1.35;
  }
  .when,
  .foot {
    color: var(--muted);
    font-size: 11px;
  }
  .foot {
    padding-left: 12px;
  }
  .foot span {
    flex: 1;
  }
  .foot button {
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
