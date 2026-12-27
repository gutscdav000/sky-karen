<!-- The button and list of the aircraft that report an emergency squawk (F-22). -->
<script lang="ts">
  import { TriangleAlert, Volume2, VolumeX, X } from "@lucide/svelte";
  import { EMERGENCIES, REPORTED_ONLY } from "../../domain/emergency.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import type { Emergencies } from "./emergencies.svelte.ts";
  let { app, emergencies }: { app: Explorer; emergencies: Emergencies } =
    $props();
  const active = $derived(emergencies.active);
  const { chime } = $derived(emergencies);
  let toggle = $state<HTMLButtonElement>();
  function close() {
    emergencies.open = false;
    toggle?.focus();
  }
  /** Arrow keys scroll the list; the app would turn the globe. */
  function key(e: KeyboardEvent) {
    if (e.key.startsWith("Arrow")) e.stopPropagation();
    if (e.key !== "Escape" || !emergencies.open) return;
    e.stopPropagation();
    close();
  }
</script>

<button
  id="emergency-toggle"
  class="panel"
  class:urgent={active.length > 0}
  title="Emergency codes"
  aria-label="Emergency codes: {active.length} aircraft"
  aria-expanded={emergencies.open}
  aria-controls="emergencies"
  bind:this={toggle}
  onclick={() => emergencies.toggle()}
  onkeydown={key}
>
  <TriangleAlert size={18} aria-hidden="true" />
  {#if active.length}<b>{active.length}</b>{/if}
</button>
{#if emergencies.open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    id="emergencies"
    class="panel"
    role="region"
    aria-label="Emergency codes"
    onkeydown={key}
  >
    <div class="head">
      <b>Emergency codes</b>
      <button class="sound" onclick={() => chime.setMuted(!chime.muted)}>
        {#if chime.muted}
          <VolumeX size={16} aria-hidden="true" /> Unmute
        {:else}
          <Volume2 size={16} aria-hidden="true" /> Mute
        {/if}
      </button>
      <button title="Close" aria-label="Close emergency codes" onclick={close}>
        <X size={18} />
      </button>
    </div>
    {#if chime.blocked && !chime.muted}
      <p class="note">Your browser blocks sound until you use the page.</p>
    {/if}
    <div class="scroll">
      {#if active.length}
        <ol>
          {#each active as { flight, code } (flight.icao24)}
            <li>
              <button
                data-icao24={flight.icao24}
                aria-current={app.selected?.icao24 === flight.icao24}
                onclick={() => emergencies.select(flight.icao24)}
              >
                <b>{flight.callsign} · {code}</b>
                <span>{EMERGENCIES[code].name}</span>
                <small>{EMERGENCIES[code].explanation}</small>
              </button>
            </li>
          {/each}
        </ol>
        <p class="about">{REPORTED_ONLY}</p>
      {:else}
        <p>No loaded aircraft reports 7500, 7600 or 7700.</p>
      {/if}
    </div>
  </div>
{/if}

<style>
  #emergency-toggle {
    top: 102px;
    /* Left of the style picker, and of the overhead button if it shows. */
    right: calc(var(--pad) + 172px);
    min-width: 50px;
    width: auto;
    height: 50px;
    padding: 0 13px;
    gap: 7px;
    border-radius: 13px;
    z-index: 2;
  }
  :global(body:has(#overhead-toggle)) #emergency-toggle {
    right: calc(var(--pad) + 410px);
  }
  #emergency-toggle.urgent {
    color: var(--emergency);
    border-color: var(--emergency);
  }
  #emergency-toggle:hover,
  #emergency-toggle[aria-expanded="true"] {
    background: color-mix(in srgb, var(--accent) 14%, #0b1626);
  }
  #emergencies {
    top: 162px;
    /* Clear of the zoom buttons. */
    right: calc(var(--pad) + 58px);
    width: 340px;
    max-height: calc(100dvh - 162px - 172px);
    display: flex;
    flex-direction: column;
    padding: 12px;
    /* Over the overhead list, which opens in the same place. */
    z-index: 3;
    font-size: 13px;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .head b {
    flex: 1;
    font-size: 14px;
  }
  .sound {
    width: auto;
    gap: 6px;
    padding: 0 10px;
    border: 1px solid var(--line);
    font-weight: 650;
  }
  .scroll {
    overflow-y: auto;
    overscroll-behavior: contain;
    min-height: 0;
    scrollbar-width: thin;
    scrollbar-color: #b1cee955 transparent;
  }
  p {
    margin: 8px 0 0;
    line-height: 1.4;
  }
  .note {
    color: #ffd38a;
  }
  .about {
    color: var(--muted);
    font-size: 11px;
  }
  ol {
    list-style: none;
    margin: 6px 0 0;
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
    gap: 2px;
    padding: 8px;
    text-align: left;
  }
  li button[aria-current="true"] {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  li b {
    color: var(--emergency);
    font-size: 14px;
  }
  @media (max-width: 970px) {
    #emergency-toggle {
      top: 78px;
    }
    #emergencies {
      top: 138px;
      max-height: calc(100dvh - 138px - 172px);
    }
  }
  /* Phones: beside the overhead button; the list opens below, over the sheet. */
  @media (max-width: 759px), (max-height: 550px) {
    #emergency-toggle {
      top: 156px;
      left: 10px;
      right: auto;
      min-width: 44px;
      height: 44px;
      padding: 0 12px;
    }
    :global(body:has(#overhead-toggle)) #emergency-toggle {
      left: 60px;
      right: auto;
    }
    #emergencies {
      top: 206px;
      left: 10px;
      right: 64px;
      width: auto;
      max-height: calc(100dvh - 206px - var(--dock) - 12px);
      z-index: 4;
    }
    .head button {
      height: 44px;
    }
    .head button:last-child {
      width: 44px;
    }
  }
  /* Landscape phones: left of the zoom buttons, clear of the left column. */
  @media (max-height: 550px) and (min-width: 560px) {
    #emergency-toggle {
      top: 106px;
      left: auto;
      right: 64px;
    }
    :global(body:has(#overhead-toggle)) #emergency-toggle {
      left: auto;
      right: 114px;
    }
    #emergencies {
      top: 58px;
      left: auto;
      right: 64px;
      width: 300px;
      max-height: calc(100dvh - 58px - var(--dock) - 12px);
    }
  }
</style>
