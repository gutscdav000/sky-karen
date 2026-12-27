<!--
  The statistics dashboard (F-24): counts and distributions of the observed
  aircraft, worldwide from the server or in the map's view. Its rows open the
  map. A native modal dialog: the browser keeps the focus in it.
-->
<script lang="ts">
  import { TriangleAlert, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { CATEGORIES } from "../../domain/category.ts";
  import type { Known, ListedAircraft } from "../../domain/stats.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import {
    ALTITUDE_BANDS,
    SPEED_BANDS,
    tokenOf,
    type Filters,
  } from "../flight-filter/filter.ts";
  import type { Dashboard } from "./dashboard.svelte.ts";
  import {
    ageText,
    boxText,
    clockText,
    coverageText,
    noEmergencyText,
    number,
  } from "./text.ts";
  let { app, dashboard }: { app: Explorer; dashboard: Dashboard } = $props();
  let dialog: HTMLDialogElement;

  const isGlobal = $derived(dashboard.scope === "global");
  const stats = $derived(isGlobal ? dashboard.global : dashboard.region);
  const live = $derived(app.mode.kind !== "sim");
  /** Text that gets older each second. */
  const age = $derived.by(() => {
    void app.second;
    const nowS = Date.now() / 1000;
    const { global, region } = dashboard;
    if (isGlobal)
      return global && ageText(global.ageS + nowS - global.receivedS);
    return region?.updateTime && ageText(nowS - region.updateTime);
  });
  const notes = $derived.by(() => {
    const out: string[] = [];
    const { global, region, problem } = dashboard;
    if (isGlobal) {
      if (problem) out.push(problem);
      if (global?.status === "stale")
        out.push(
          "The server's data is stale: this is the sky at the snapshot time, not now.",
        );
      else if (global?.status === "degraded")
        out.push("The server's data is degraded: some updates failed.");
    } else if (region?.partial)
      out.push(
        "The loaded aircraft do not cover the whole view yet: the counts are incomplete.",
      );
    if (app.feed?.status === "error")
      out.push("Live data requests fail: the numbers do not update now.");
    else if (!isGlobal && app.feed?.status === "stale")
      out.push("The live data is stale.");
    return out;
  });

  $effect(() => {
    if (dashboard.open && !dialog.open) dialog.showModal();
    else if (!dashboard.open && dialog.open) dialog.close();
  });
  $effect(() => {
    // Each feed update, and each second for the first one after a wait.
    void app.feed;
    void app.second;
    untrack(() => dashboard.sync());
  });

  const label = (
    list: readonly { id: string; label: string }[],
    id: string,
  ): string => list.find((x) => x.id === id)?.label ?? id;
  const largest = (rows: readonly { count: number }[]) =>
    Math.max(1, ...rows.map((r) => r.count));
</script>

<!-- One counted group: a bar with its number. A click opens the map. -->
{#snippet bar(
  name: string,
  count: number,
  max: number,
  filters?: Partial<Filters>,
)}
  {@const fraction = count / max}
  <li>
    {#if filters && count}
      <button
        class="row"
        style:--fraction={fraction}
        title={`Show ${name} on the map`}
        onclick={() => dashboard.openGroup(filters)}
      >
        <span>{name}</span><b>{number(count)}</b>
      </button>
    {:else}
      <div class="row" class:none={!count} style:--fraction={fraction}>
        <span>{name}</span><b>{number(count)}</b>
      </div>
    {/if}
  </li>
{/snippet}

{#snippet coverage(what: string, group: Known, of = "aircraft")}
  <p class="coverage">{coverageText(what, group, of)}</p>
{/snippet}

{#snippet aircraft(
  list: readonly ListedAircraft[],
  value: (a: ListedAircraft) => string,
)}
  {#each list as a (a.icao24)}
    <li>
      <button
        class="row plain"
        title="Show this aircraft on the map"
        onclick={() => dashboard.openAircraft(a)}
      >
        <span>
          {a.callsign ?? a.icao24.toUpperCase()}
          <small>{a.type ?? "Type unknown"}</small>
        </span>
        <b>{value(a)}</b>
      </button>
    </li>
  {/each}
{/snippet}

<!-- The app's own shortcuts must not act behind the dialog. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
<dialog
  id="stats"
  bind:this={dialog}
  aria-labelledby="stats-title"
  onclose={() => dashboard.close()}
  onkeydown={(e) => e.stopPropagation()}
  onclick={(e) => e.target === dialog && dashboard.close()}
>
  {#if dashboard.open}
    <div class="head">
      <h2 id="stats-title">
        {live ? "Observed aircraft" : "Simulated aircraft"}
      </h2>
      <div class="scope" role="group" aria-label="Area">
        <button
          aria-pressed={isGlobal}
          disabled={!dashboard.hasGlobal}
          title={dashboard.hasGlobal
            ? undefined
            : "The simulation has no global statistics"}
          onclick={() => dashboard.choose("global")}
        >
          Global
        </button>
        <button
          aria-pressed={!isGlobal}
          onclick={() => dashboard.choose("region")}
        >
          Map region
        </button>
      </div>
      <button
        class="close"
        title="Close"
        aria-label="Close statistics"
        onclick={() => dashboard.close()}
      >
        <X size={18} />
      </button>
    </div>
    <div class="scroll">
      <p id="stats-source">
        {#if !live}
          Fictional flights of the built-in simulation, not real traffic.
        {:else if isGlobal}
          Aircraft that OpenSky Network receivers observed worldwide. Coverage
          is uneven, so this is not all air traffic.
        {:else}
          Aircraft that OpenSky Network receivers observed in the map region, as
          drawn on the map. This is not all air traffic.
        {/if}
        Map filters do not change these numbers.
      </p>
      <p id="stats-time">
        {#if isGlobal && dashboard.global}
          <b>Global</b> · Snapshot {clockText(dashboard.global.snapshotTime)} UTC
          · {age}
        {:else if !isGlobal && dashboard.region}
          {@const { box, updateTime } = dashboard.region}
          <b>Map region</b> · {box
            ? boxText(box)
            : "all aircraft loaded on the map"}
          {#if updateTime}
            · Update {clockText(updateTime)} UTC · {age}
          {/if}
        {/if}
      </p>
      <div role="status">
        {#each notes as note}
          <p class="note">
            <TriangleAlert size={14} aria-hidden="true" />{note}
          </p>
        {/each}
        {#if !stats && !notes.length}<p>Counting aircraft…</p>{/if}
      </div>
      {#if stats}
        {@const n = stats.aircraft}
        <dl>
          <div>
            <dt>Observed</dt>
            <dd>{number(n.total)}</dd>
          </div>
          <div>
            <dt>Airborne</dt>
            <dd>{number(n.airborne)}</dd>
          </div>
          <div>
            <dt>On ground</dt>
            <dd>{number(n.onGround)}</dd>
          </div>
          <div>
            <dt>Ground state unknown</dt>
            <dd>{number(n.groundUnknown)}</dd>
          </div>
        </dl>
        {#if live}
          <p class="coverage">
            Not counted: {number(n.stale)} with an old position{#if n.withoutPosition !== undefined},
              {number(n.withoutPosition)} without a position{/if}.
          </p>
        {/if}
        <div class="groups">
          <section aria-labelledby="stats-emergencies" class="wide">
            <h3 id="stats-emergencies">Reported emergency squawks</h3>
            {#if stats.emergencies}
              {@const e = stats.emergencies}
              {#if e.count}
                <ol>{@render aircraft(e.aircraft, (a) => a.squawk ?? "")}</ol>
                {#if e.count > e.aircraft.length}
                  <p class="coverage">
                    {number(e.count)} in total; the first {e.aircraft.length} are
                    listed.
                  </p>
                {/if}
              {:else}
                <p>{noEmergencyText(e)}</p>
              {/if}
              {@render coverage("Squawk", e)}
              <p class="coverage">
                A squawk can be set by mistake. It does not confirm an
                emergency.
              </p>
            {:else}
              <p>
                Not available here: no aircraft on the map has a known squawk.
                {#if live}See Global.{/if}
              </p>
            {/if}
          </section>
          <section aria-labelledby="stats-highest">
            <h3 id="stats-highest">Highest</h3>
            <ol>
              {@render aircraft(
                stats.highest,
                (a) => `${number(a.altitude ?? 0)} ft`,
              )}
            </ol>
            <p class="coverage">Airborne aircraft with a known altitude.</p>
          </section>
          <section aria-labelledby="stats-fastest">
            <h3 id="stats-fastest">Fastest over ground</h3>
            <ol>
              {@render aircraft(
                stats.fastest,
                (a) => `${number(a.speed ?? 0)} kt`,
              )}
            </ol>
            <p class="coverage">Airborne aircraft with a known speed.</p>
          </section>
          <section aria-labelledby="stats-categories">
            <h3 id="stats-categories">Category</h3>
            <ul>
              {#each stats.categories as { id, count } (id)}
                {@render bar(
                  label(CATEGORIES, id),
                  count,
                  largest(stats.categories),
                  { category: [id] },
                )}
              {/each}
            </ul>
            <p class="coverage">
              From the callsign, address and type. Without evidence: Unknown.
            </p>
          </section>
          <section aria-labelledby="stats-operators">
            <h3 id="stats-operators">Top operators in the air</h3>
            <ul>
              {#each stats.operators.top as o (o.code)}
                {@render bar(
                  o.name ? `${o.name} (${o.code})` : o.code,
                  o.count,
                  largest(stats.operators.top),
                  { operator: [tokenOf("operator", o.code)] },
                )}
              {/each}
            </ul>
            {@render coverage("Operator", stats.operators, "airborne aircraft")}
          </section>
          <section aria-labelledby="stats-types">
            <h3 id="stats-types">Common types</h3>
            <ul>
              {#each stats.types.top as t (t.code)}
                {@render bar(t.code, t.count, largest(stats.types.top), {
                  type: [tokenOf("type", t.code)],
                })}
              {/each}
            </ul>
            {@render coverage("Type", stats.types)}
          </section>
          <section aria-labelledby="stats-military">
            <h3 id="stats-military">Military / government types</h3>
            <ul>
              {#each stats.types.military as t (t.code)}
                {@render bar(t.code, t.count, largest(stats.types.military), {
                  category: ["military"],
                  type: [tokenOf("type", t.code)],
                })}
              {:else}
                <li>No identified one with a known type.</li>
              {/each}
            </ul>
            <p class="coverage">
              Only identifiable aircraft: others can be among Unknown.
            </p>
          </section>
          <section aria-labelledby="stats-altitude">
            <h3 id="stats-altitude">Altitude</h3>
            <ul>
              {#each stats.altitude.bands as { id, count } (id)}
                {@render bar(
                  label(ALTITUDE_BANDS, id),
                  count,
                  largest(stats.altitude.bands),
                  { altitude: [id] },
                )}
              {/each}
            </ul>
            {@render coverage("Altitude or ground state", stats.altitude)}
          </section>
          <section aria-labelledby="stats-speed">
            <h3 id="stats-speed">Ground speed</h3>
            <ul>
              {#each stats.speed.bands as { id, count } (id)}
                {@render bar(
                  label(SPEED_BANDS, id),
                  count,
                  largest(stats.speed.bands),
                  { speed: [id] },
                )}
              {/each}
            </ul>
            {@render coverage("Speed", stats.speed)}
          </section>
          <section aria-labelledby="stats-countries">
            <h3 id="stats-countries">Country below the aircraft</h3>
            {#if stats.countries}
              <ul>
                {#each stats.countries.top as c (c.name)}
                  {@render bar(c.name, c.count, largest(stats.countries.top))}
                {/each}
              </ul>
              <p class="coverage">
                {number(stats.countries.known)} over land, {number(
                  stats.countries.unknown,
                )} over sea or no mapped country. The position counts, not the registration.
                Approximate near borders and coasts.
              </p>
            {:else}
              <p>The country outlines did not load.</p>
            {/if}
          </section>
        </div>
      {/if}
    </div>
  {/if}
</dialog>

<style>
  dialog {
    width: min(1040px, calc(100vw - 48px));
    max-width: none;
    height: min(800px, calc(100dvh - 48px));
    max-height: none;
    padding: 0;
    overflow: hidden;
    color: inherit;
    /* Opaque, and no backdrop filter: the map keeps drawing behind it. */
    background: #0b1626;
    border: 1px solid var(--line);
    border-radius: 16px;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: #03091799;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 14px 16px;
    border-bottom: 1px solid var(--line);
  }
  h2 {
    margin: 0 auto 0 0;
    font-size: 18px;
  }
  h3 {
    margin: 0 0 8px;
    font-size: 14px;
  }
  .scope {
    display: flex;
    gap: 6px;
  }
  .scope button {
    width: auto;
    padding: 0 12px;
    border: 1px solid var(--line);
    font-size: 13px;
    font-weight: 650;
  }
  .scope button[aria-pressed="true"] {
    color: var(--accent);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .scope button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .scroll {
    min-height: 0;
    padding: 14px 16px 18px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: #b1cee955 transparent;
  }
  p {
    margin: 0 0 8px;
    font-size: 13px;
    line-height: 1.4;
  }
  #stats-time {
    font: 12px var(--mono);
    color: var(--muted);
  }
  #stats-time b {
    color: var(--accent);
  }
  .note {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #ffd38a;
  }
  .note :global(svg) {
    flex-shrink: 0;
  }
  .coverage {
    margin: 8px 0 0;
    color: var(--muted);
    font-size: 11px;
  }
  dl {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
    margin: 12px 0 0;
  }
  dl div {
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 12px;
  }
  dt {
    font-size: 12px;
    color: var(--muted);
  }
  dd {
    margin: 2px 0 0;
    font-size: 24px;
    font-weight: 700;
  }
  .groups {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
    gap: 10px;
    margin-top: 12px;
  }
  /* The app's own <section> is the fixed left column. */
  section {
    position: static;
    width: auto;
    min-width: 0;
    padding: 12px;
    overflow: visible;
    pointer-events: auto;
    border: 1px solid var(--line);
    border-radius: 12px;
  }
  .wide {
    grid-column: 1 / -1;
  }
  ul,
  ol {
    display: grid;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 13px;
  }
  .row {
    position: relative;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    width: 100%;
    height: auto;
    min-height: 28px;
    padding: 3px 8px 7px;
    text-align: left;
    border-radius: 6px;
  }
  .row.plain {
    padding-block: 5px;
  }
  /* The bar: thin, below its label. */
  .row:not(.plain)::after {
    content: "";
    position: absolute;
    left: 8px;
    bottom: 2px;
    width: calc((100% - 16px) * var(--fraction));
    height: 3px;
    border-radius: 0 3px 3px 0;
    background: var(--accent);
  }
  .row.none {
    color: var(--muted);
  }
  .row span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row b {
    font: 600 12px var(--mono);
    white-space: nowrap;
  }
  small {
    display: inline;
    margin-left: 6px;
    font: 11px var(--mono);
    color: var(--muted);
  }
  @media (max-width: 759px), (max-height: 550px) {
    dialog {
      width: 100vw;
      height: 100dvh;
      border: 0;
      border-radius: 0;
    }
    .head {
      gap: 8px;
      padding: 8px 10px;
    }
    h2 {
      font-size: 15px;
    }
    .scope button,
    .close {
      min-width: 44px;
      height: 44px;
      padding: 0 10px;
    }
    .scroll {
      padding: 10px;
    }
    button.row {
      min-height: 44px;
    }
  }
  @media (max-width: 559px) {
    dl {
      grid-template-columns: repeat(2, 1fr);
    }
  }
</style>
