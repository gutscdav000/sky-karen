<!-- The button and list of the followed aircraft (F-21). -->
<script lang="ts">
  import { Star, X } from "@lucide/svelte";
  import { groundLabel } from "../../domain/ground.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import { peekStats } from "../flight-details/format.ts";
  import type { FollowRow, Follows } from "./follows.svelte.ts";
  import { MAX_FOLLOWED } from "./list.ts";
  let { app, follows }: { app: Explorer; follows: Follows } = $props();
  let toggle = $state<HTMLButtonElement>();
  function status({ state, report }: FollowRow): string {
    if (!report) return "Unavailable";
    const doing = report.onGround
      ? groundLabel({ speed: report.speedKt, stale: state !== "live" })
      : ["In the air", peekStats(undefined, report.speedKt)]
          .filter(Boolean)
          .join(" · ");
    return state === "live" ? doing : `${doing} · outside this area`;
  }
  function close() {
    follows.open = false;
    toggle?.focus();
  }
  /** Arrow keys scroll the list; the app would turn the globe. */
  function key(e: KeyboardEvent) {
    if (e.key.startsWith("Arrow")) e.stopPropagation();
    if (e.key !== "Escape" || !follows.open) return;
    e.stopPropagation();
    close();
  }
</script>

<button
  id="follow-toggle"
  class="panel"
  title="Followed aircraft"
  aria-label="Followed aircraft: {follows.rows.length}"
  aria-expanded={follows.open}
  aria-controls="follows"
  bind:this={toggle}
  onclick={() => (follows.open = !follows.open)}
  onkeydown={key}
>
  <Star size={18} aria-hidden="true" />
  {#if follows.rows.length}<b>{follows.rows.length}</b>{/if}
</button>
{#if follows.open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    id="follows"
    class="panel"
    role="region"
    aria-label="Followed aircraft"
    onkeydown={key}
  >
    <div class="head">
      <b>Followed aircraft</b>
      <span>{follows.rows.length} of {MAX_FOLLOWED}</span>
      <button
        title="Close"
        aria-label="Close followed aircraft"
        onclick={close}
      >
        <X size={18} />
      </button>
    </div>
    <div class="scroll">
      {#if follows.rows.length}
        <ul>
          {#each follows.rows as row (row.icao24)}
            <li>
              <button
                class="pick"
                data-icao24={row.icao24}
                aria-current={app.selected?.icao24 === row.icao24}
                disabled={!row.report}
                onclick={() => follows.select(row.icao24)}
              >
                <b>{row.callsign}</b>
                <span>{status(row)}</span>
              </button>
              <button
                class="remove"
                title="Unfollow"
                aria-label="Unfollow {row.callsign}"
                onclick={() => follows.toggle(row.icao24, row.callsign)}
              >
                <X size={16} />
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p>Select an aircraft and press the star to follow it.</p>
      {/if}
      <p class="about">
        A notification shows each takeoff and landing seen while this page is
        open. Outside the loaded area, an aircraft is checked about every five
        minutes, so some can come late or be missed. The list stays in this
        browser.
      </p>
    </div>
  </div>
{/if}

<style>
  #follow-toggle {
    top: 102px;
    /* Left of the emergency button. */
    right: calc(var(--pad) + 240px);
    min-width: 50px;
    width: auto;
    height: 50px;
    padding: 0 13px;
    gap: 7px;
    border-radius: 13px;
    z-index: 2;
  }
  :global(body:has(#overhead-toggle)) #follow-toggle {
    right: calc(var(--pad) + 478px);
  }
  #follow-toggle:hover,
  #follow-toggle[aria-expanded="true"] {
    background: color-mix(in srgb, var(--accent) 14%, #0b1626);
  }
  #follows {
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
  .head span {
    color: var(--muted);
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
  .about {
    color: var(--muted);
    font-size: 11px;
  }
  ul {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
  }
  li {
    display: flex;
    align-items: center;
  }
  li + li {
    border-top: 1px solid var(--line);
  }
  .pick {
    flex: 1;
    min-width: 0;
    height: auto;
    min-height: 48px;
    display: grid;
    justify-content: stretch;
    gap: 2px;
    padding: 6px 8px;
    text-align: left;
  }
  .pick[aria-current="true"] {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  .pick b {
    font-size: 14px;
  }
  .pick span {
    color: var(--muted);
  }
  .remove {
    flex: none;
    width: 44px;
    height: 44px;
  }
  @media (max-width: 970px) {
    #follow-toggle {
      top: 78px;
    }
    #follows {
      top: 138px;
      max-height: calc(100dvh - 138px - 172px);
    }
  }
  /* No room left of the emergency button: under it. */
  @media (max-width: 860px) {
    :global(body:has(#overhead-toggle)) #follow-toggle {
      top: 138px;
      right: calc(var(--pad) + 410px);
    }
  }
  /* Phones: beside the emergency button; the list opens below, over the sheet. */
  @media (max-width: 759px), (max-height: 550px) {
    #follow-toggle {
      top: 156px;
      left: 76px;
      right: auto;
      min-width: 44px;
      height: 44px;
      padding: 0 12px;
    }
    :global(body:has(#overhead-toggle)) #follow-toggle {
      top: 156px;
      left: 126px;
      right: auto;
    }
    #follows {
      top: 206px;
      left: 10px;
      right: 64px;
      width: auto;
      max-height: calc(100dvh - 206px - var(--dock) - 12px);
      z-index: 4;
    }
    .head button {
      width: 44px;
      height: 44px;
    }
  }
  /* Landscape phones: left of the emergency button. */
  @media (max-height: 550px) and (min-width: 560px) {
    #follow-toggle {
      top: 106px;
      left: auto;
      right: 128px;
    }
    :global(body:has(#overhead-toggle)) #follow-toggle {
      top: 106px;
      left: auto;
      right: 178px;
    }
    #follows {
      top: 58px;
      left: auto;
      right: 64px;
      width: 300px;
      max-height: calc(100dvh - 58px - var(--dock) - 12px);
    }
  }
</style>
