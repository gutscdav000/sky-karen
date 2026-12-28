<!-- One of the airport board's two lists. On a phone (`collapsible`) its
     header is a button that folds the list away; the count stays in view.
     Side by side on a larger screen, each list scrolls on its own under its
     header. -->
<script lang="ts">
  import { ChevronDown } from "@lucide/svelte";
  import type { Snippet } from "svelte";
  let {
    id,
    title,
    count,
    collapsible,
    open = $bindable(true),
    children,
  }: {
    id: string;
    title: string;
    count: number;
    collapsible: boolean;
    open?: boolean;
    children: Snippet;
  } = $props();
</script>

<div class="list" role="region" aria-labelledby="{id}-title">
  <h2 id="{id}-title">
    {#if collapsible}
      <button
        type="button"
        aria-expanded={open}
        aria-controls="{id}-list"
        onclick={() => (open = !open)}
      >
        {title} <span>{count}</span>
        <i class:open aria-hidden="true"><ChevronDown size={18} /></i>
      </button>
    {:else}
      {title} <span>{count}</span>
    {/if}
  </h2>
  <div class="rows" id="{id}-list" hidden={collapsible && !open}>
    {@render children()}
  </div>
</div>

<style>
  .list {
    min-width: 0;
  }
  h2 {
    margin: 0 0 6px;
    font-size: 15px;
  }
  span {
    font: 13px var(--mono);
    margin-left: 4px;
    color: var(--accent);
  }
  h2 button {
    width: 100%;
    height: auto;
    min-height: 44px;
    justify-content: flex-start;
    gap: 0;
    padding: 0 6px;
    font: inherit;
    color: inherit;
    border-radius: 9px;
  }
  i {
    display: flex;
    margin-left: auto;
    color: var(--muted);
    transform: rotate(-90deg);
  }
  i.open {
    transform: none;
  }
  /* Side by side (not the compact layout of src/compact.ts): each list
     scrolls on its own, under its header. */
  @media (min-width: 760px) and (min-height: 551px) {
    .list {
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .rows {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
  }
</style>
