<!-- One advanced text filter: type or pick a value, Enter adds it. -->
<script lang="ts">
  import { X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  import {
    UNKNOWN,
    facetOf,
    toggled,
    tokenOf,
    type TextDimension,
  } from "./filter.ts";
  let {
    app,
    dimension,
    label,
    hint,
    suggest = false,
  }: {
    app: Explorer;
    dimension: TextDimension;
    label: string;
    hint: string;
    /** Offer the values that the fleet holds. */
    suggest?: boolean;
  } = $props();
  let text = $state("");
  const values = $derived(app.filters[dimension]);
  const facet = $derived.by(() => {
    void app.detailsLoaded;
    return facetOf(app.flights, dimension, app.loadedDetails);
  });
  function add() {
    const token = tokenOf(dimension, text);
    text = "";
    if (token && !values.includes(token)) toggle(token);
  }
  const toggle = (value: string) =>
    app.setFilters(toggled(app.filters, dimension, value));
</script>

<div class="field">
  <label for="filter-{dimension}">{label}</label>
  <div class="values">
    {#each values.filter((v) => v !== UNKNOWN) as value (value)}
      <button
        class="chip"
        aria-label="Remove {label.toLowerCase()} {value}"
        onclick={() => toggle(value)}
      >
        {value}<X size={13} aria-hidden="true" />
      </button>
    {/each}
    <input
      id="filter-{dimension}"
      bind:value={text}
      placeholder={hint}
      autocomplete="off"
      autocapitalize="characters"
      spellcheck="false"
      enterkeyhint="done"
      list={suggest ? `filter-${dimension}-values` : undefined}
      onkeydown={(e) => {
        if (e.key === "Enter") add();
      }}
      onchange={add}
    />
    <button
      class="chip"
      aria-pressed={values.includes(UNKNOWN)}
      aria-label="{label} unknown, {facet.unknown} aircraft"
      onclick={() => toggle(UNKNOWN)}
    >
      Unknown <small>{facet.unknown}</small>
    </button>
  </div>
  {#if suggest}
    <datalist id="filter-{dimension}-values">
      {#each facet.values.slice(0, 200) as v (v.value)}
        <option value={v.value}>
          {v.label === v.value ? "" : `${v.label} · `}{v.count}
        </option>
      {/each}
    </datalist>
  {/if}
</div>

<style>
  .field {
    margin-top: 12px;
  }
  label {
    height: auto;
    padding: 0 0 5px;
    font-size: 12px;
  }
  .values {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  input {
    flex: 1 1 110px;
    min-width: 0;
    height: 34px;
    padding: 0 10px;
    border: 1px solid var(--line);
    border-radius: 9px;
    font-size: 13px;
  }
  input:focus-visible {
    outline: 2px solid var(--accent);
  }
  @media (max-width: 759px), (max-height: 550px) {
    input {
      height: 44px;
      /* Smaller text makes iOS zoom the page. */
      font-size: 16px;
    }
  }
</style>
