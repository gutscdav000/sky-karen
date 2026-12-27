<script lang="ts">
  import { Radar, X } from "@lucide/svelte";
  import {
    altitudeText,
    bearingText,
    closestText,
    milesText,
    typeText,
  } from "./text.ts";
  import { RADII_MI } from "./nearby.ts";
  import type { Overhead } from "./overhead.svelte.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app, overhead }: { app: Explorer; overhead: Overhead } = $props();
  /** The likeliest ones; a longer list guesses nothing. */
  const MAX_ROWS = 20;
  const view = $derived(overhead.view);
  const rows = $derived(view?.candidates.slice(0, MAX_ROWS) ?? []);
  let toggle = $state<HTMLButtonElement>();
  function close() {
    overhead.close();
    toggle?.focus();
  }
  /** Arrow keys scroll the list; the app would turn the globe. */
  function panelKey(e: KeyboardEvent) {
    if (e.key.startsWith("Arrow")) e.stopPropagation();
    else escape(e);
  }
  function escape(e: KeyboardEvent) {
    if (e.key !== "Escape" || !overhead.open) return;
    e.stopPropagation();
    close();
  }
  // Compact screens: opening the details sheet takes the list's place.
  let wasCollapsed = false;
  $effect(() => {
    if (app.compact && wasCollapsed && !app.collapsed) overhead.close();
    wasCollapsed = app.collapsed;
  });
</script>

{#if overhead.available}
  <button
    id="overhead-toggle"
    class="panel"
    title="What just flew over me?"
    aria-label="What just flew over me?"
    aria-expanded={overhead.open}
    aria-controls="overhead"
    bind:this={toggle}
    onclick={() => overhead.toggle()}
    onkeydown={escape}
  >
    <Radar size={18} aria-hidden="true" /><span>What just flew over me?</span>
  </button>
{/if}
{#if view}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    id="overhead"
    class="panel"
    role="region"
    aria-label="What just flew over me?"
    onkeydown={panelKey}
  >
    <div class="head">
      <b>Likely aircraft near you</b>
      <button title="Close" aria-label="Close nearby aircraft" onclick={close}>
        <X size={18} />
      </button>
    </div>
    <div class="radius" role="group" aria-label="Radius">
      {#each RADII_MI as mi}
        <button
          aria-pressed={overhead.radiusMi === mi}
          onclick={() => (overhead.radiusMi = mi)}
        >
          {mi} miles
        </button>
      {/each}
    </div>
    <div class="scroll">
      <div role="status">
        {#each view.notes as note}<p class="note">{note}</p>{/each}
        {#if view.empty}<p class="empty">{view.empty}</p>{/if}
      </div>
      {#if rows.length}
        <ol>
          {#each rows as c (c.icao24)}
            <li>
              <button
                data-icao24={c.icao24}
                aria-current={app.selected?.icao24 === c.icao24}
                onclick={() => overhead.select(c.icao24)}
              >
                <span class="line">
                  <b>{c.callsign}</b>
                  <span class="where">
                    {milesText(c.distanceMi)}
                    {bearingText(c.bearing)}
                  </span>
                </span>
                <span class="line">
                  <span>{c.route ?? "Route unknown"}</span>
                  <span>{altitudeText(c)}</span>
                </span>
                {#if c.operator}<span>{c.operator}</span>{/if}
                <span class="type">{typeText(c)}</span>
                {#if c.closest}<span>{closestText(c.closest)}</span>{/if}
                {#if c.motion === "stale"}
                  <span class="old">Stale position</span>
                {:else if c.motion === "predicted"}
                  <span class="old">Estimated position, no new report</span>
                {/if}
              </button>
            </li>
          {/each}
        </ol>
      {/if}
      <p class="about">
        {#if view.candidates.length > rows.length}
          Showing {rows.length} of {view.candidates.length}.
        {/if}
        Best guesses, not confirmed flyovers. Positions are about
        {Math.round(view.behindS)} s behind real time, and the live feed does not
        receive every aircraft. Your location stays in this browser.
      </p>
    </div>
  </div>
{/if}

<style>
  #overhead-toggle {
    top: 102px;
    /* Left of the style picker. */
    right: calc(var(--pad) + 172px);
    width: auto;
    height: 50px;
    padding: 0 14px;
    gap: 9px;
    border-radius: 13px;
    font-size: 13px;
    font-weight: 650;
    z-index: 2;
  }
  #overhead-toggle :global(svg) {
    color: var(--accent);
  }
  #overhead-toggle:hover,
  #overhead-toggle[aria-expanded="true"] {
    background: color-mix(in srgb, var(--accent) 14%, #0b1626);
  }
  #overhead {
    top: 162px;
    /* Clear of the zoom buttons. */
    right: calc(var(--pad) + 58px);
    width: 340px;
    max-height: calc(100dvh - 162px - 172px);
    min-height: 150px;
    display: flex;
    flex-direction: column;
    padding: 12px;
    z-index: 2;
    font-size: 12px;
  }
  .head,
  .line {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
  }
  .head b {
    font-size: 14px;
  }
  .radius {
    display: flex;
    gap: 6px;
    margin: 6px 0 8px;
  }
  .radius button {
    flex: 1;
    border: 1px solid var(--line);
    font-weight: 650;
  }
  .radius button[aria-pressed="true"] {
    color: var(--accent);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .scroll {
    overflow-y: auto;
    overscroll-behavior: contain;
    min-height: 0;
    scrollbar-width: thin;
    scrollbar-color: #b1cee955 transparent;
  }
  p {
    margin: 0 0 8px;
    line-height: 1.4;
  }
  .note,
  .old {
    color: #ffd38a;
  }
  .empty {
    font-size: 13px;
  }
  .about {
    margin: 8px 0 0;
    color: var(--muted);
    font-size: 11px;
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li button {
    width: 100%;
    height: auto;
    min-height: 44px;
    display: grid;
    justify-content: stretch;
    gap: 3px;
    padding: 8px;
    text-align: left;
    border-radius: 9px;
    color: var(--muted);
  }
  li + li {
    border-top: 1px solid var(--line);
  }
  li button[aria-current="true"] {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  li b {
    color: #f6faff;
    font-size: 14px;
  }
  /* A long model name wraps, also one without spaces. */
  .type {
    overflow-wrap: anywhere;
  }
  .where {
    color: var(--accent);
    font: 12px var(--mono);
  }
  /* The panel covers the trail legend's place. */
  :global(body:has(#overhead) #altitude-legend) {
    visibility: hidden;
  }
  @media (max-width: 970px) {
    #overhead-toggle {
      top: 78px;
    }
    #overhead {
      top: 138px;
      max-height: calc(100dvh - 138px - 172px);
    }
  }
  /* Phones: an icon under the search field and the filter bar; the list opens
     below it, between the zoom buttons and the camera toolbar. */
  @media (max-width: 759px), (max-height: 550px) {
    #overhead-toggle {
      top: 156px;
      left: 10px;
      right: auto;
      width: 44px;
      height: 44px;
      padding: 0;
    }
    #overhead-toggle span {
      display: none;
    }
    #overhead {
      top: 206px;
      left: 10px;
      right: 64px;
      width: auto;
      max-height: calc(100dvh - 206px - var(--dock) - var(--sheet, 0px) - 62px);
      z-index: 3;
    }
    :global(body:has(article[hidden])) #overhead {
      max-height: calc(100dvh - 206px - var(--dock) - 62px);
    }
    .radius button,
    .head button {
      height: 44px;
    }
    .head button {
      width: 44px;
      margin: -8px -8px -8px 0;
    }
    :global(body:has(#overhead-toggle) #chase-hud) {
      top: 206px;
    }
  }
  /* Portrait phones: the list covers an open sheet and the toolbar on top of
     it. They only turn invisible: a new layout would move the camera, and
     that could request another area. */
  @media (max-width: 759px) and (min-height: 551px), (max-width: 559px) {
    :global(body:has(#overhead)) :global(article:not(.collapsed)),
    :global(body:has(#overhead):has(article:not(.collapsed):not([hidden])))
      :global(#orbit-controls) {
      visibility: hidden;
    }
    :global(body:has(article:not(.collapsed):not([hidden]))) #overhead {
      max-height: calc(100dvh - 206px - var(--dock) - 12px);
    }
  }
  /* Landscape phones: the left column holds the card, so both sit left of
     the zoom buttons, and the open list covers the style picker. */
  @media (max-height: 550px) and (min-width: 560px) {
    #overhead-toggle {
      top: 106px;
      left: auto;
      right: 64px;
    }
    #overhead,
    :global(body:has(article[hidden])) #overhead {
      top: 58px;
      left: auto;
      right: 64px;
      width: 300px;
      max-height: calc(100dvh - 58px - var(--dock) - 62px);
      z-index: 4;
    }
    :global(body:has(#overhead-toggle) #chase-hud) {
      top: 110px;
    }
  }
</style>
