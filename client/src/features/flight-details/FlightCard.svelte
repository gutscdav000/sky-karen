<script lang="ts">
  import { Plane, ChevronDown, ChevronUp, History, X } from "@lucide/svelte";
  import type { DetailsResult } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import {
    DASH,
    altitudeFt,
    flightLevel,
    knots,
    motionLabel,
    routeCodes,
    sourcesLine,
    text,
    verticalRate,
  } from "./format.ts";
  let {
    app,
    shown = true,
    onclose,
  }: {
    app: Explorer;
    /** False hides the card (the compact flight mode toggle). */
    shown?: boolean;
    /** Replaces closing the details, for example to hide it in the toggle. */
    onclose?: () => void;
  } = $props();
  const f = $derived(app.selected);
  const live = $derived(!!f?.telemetry);
  const now = $derived(f?.position(app.second));
  const report = $derived(f?.telemetry?.(app.second));
  const icao24 = $derived(f?.icao24);
  // Live flights: details from the source, loaded once per selected address.
  let lookup = $state.raw<{ icao24: string; result?: DetailsResult }>();
  $effect(() => {
    const id = icao24;
    if (!id || !live) return;
    lookup = { icao24: id };
    let current = true;
    app.loadDetails(id)?.then((result) => {
      if (current) lookup = { icao24: id, result };
    });
    return () => {
      current = false;
    };
  });
  const result = $derived(
    lookup?.icao24 === icao24 ? lookup?.result : undefined,
  );
  const details = $derived(
    result?.kind === "found" ? result.details : undefined,
  );
  const route = $derived(live ? details?.route : f?.route);
  const phase = $derived(f?.plan?.progress(app.second) ?? 0);
  const typeText = $derived(
    text(details?.typeName ?? details?.typeCode ?? f?.meta?.model),
  );
</script>

{#if f && now}
  <article
    class="panel"
    class:collapsed={app.collapsed}
    hidden={!app.open || !shown}
  >
    <div class="identity">
      <div class="badge"><Plane /></div>
      <div>
        <h2>{f.callsign}</h2>
        <small>
          {live ? (details?.operator ?? "") : (f.meta?.airline ?? "")}
        </small>
      </div>
      <div class="summary">{routeCodes(route)}</div>
      <button
        title="Toggle details"
        aria-expanded={!app.collapsed}
        onclick={() => (app.collapsed = !app.collapsed)}
      >
        {#if app.collapsed}<ChevronDown size={18} />{:else}<ChevronUp
            size={18}
          />{/if}
      </button>
      <button
        title="Close details"
        onclick={() => (onclose ? onclose() : (app.open = false))}
      >
        <X size={18} />
      </button>
    </div>
    <div class="detail">
      {#if route}
        <div class="route">
          <div>
            <button
              class="port"
              title="Zoom to {route.from.city}"
              onclick={() => app.airport(route.from)}
            >
              <b>{route.from.code}</b>
            </button><small>{route.from.city}</small>
          </div>
          {#if !live}
            <div class="track">
              <div style:width={phase * 100 + "%"}><Plane size={18} /></div>
            </div>
          {/if}
          <div>
            <button
              class="port"
              title="Zoom to {route.to.city}"
              onclick={() => app.airport(route.to)}
            >
              <b>{route.to.code}</b>
            </button><small>{route.to.city}</small>
          </div>
        </div>
      {:else if live}
        <p id="lookup" class="route">
          {#if !result}
            Loading aircraft details…
          {:else if result.kind === "unknown"}
            Unknown aircraft
          {:else if result.kind === "unavailable"}
            Aircraft details unavailable
          {:else}
            Route unknown
          {/if}
        </p>
      {/if}
      {#if report}
        <div class="stats">
          <div>
            Altitude<strong id="alt">
              {#if report.onGround && report.altitude === undefined}
                Ground
              {:else}
                {altitudeFt(report.altitude)} <em>ft</em>
              {/if}
            </strong>
          </div>
          <div>
            Flight level<strong id="fl">{flightLevel(report.altitude)}</strong>
          </div>
          <div>
            Ground speed<strong>{knots(report.speed)} <em>kt</em></strong>
          </div>
          <div>
            Vertical rate<strong id="vr">
              {verticalRate(report.verticalRate)} <em>ft/min</em>
            </strong>
          </div>
          <div>
            Position<strong id="motion" class={report.motion}>
              {motionLabel(report.motion)}
            </strong>
          </div>
          <div>
            Source<strong id="src">{report.positionSource ?? DASH}</strong>
          </div>
        </div>
        <dl class="facts">
          <dt>ICAO 24</dt>
          <dd>{f.icao24}</dd>
          <dt>Registration</dt>
          <dd id="reg">{text(details?.registration)}</dd>
          <dt>Type</dt>
          <dd id="type">{typeText}</dd>
          <dt>Operator</dt>
          <dd>{text(details?.operator)}</dd>
        </dl>
        {#if details}
          <p id="sources" class="sources">
            Details: {sourcesLine(details.sources)}
          </p>
        {/if}
        {#if app.canTrack}
          <button
            id="track"
            class="track-flight"
            onclick={() => app.track(f.icao24)}
          >
            <History size={16} /> Track this flight
          </button>
        {/if}
      {:else}
        <div class="stats">
          <div>
            Altitude<strong id="alt">
              {now.altitude.toLocaleString("en-US")} <em>ft</em>
            </strong>
          </div>
          <div>
            Ground speed<strong>
              {now.speed === undefined ? "–" : Math.round(now.speed)}
              <em>kt</em>
            </strong>
          </div>
        </div>
        {#if f.meta?.model}
          <div class="model"><Plane size={18} />{f.meta.model}</div>
        {/if}
      {/if}
    </div>
  </article>
{/if}

<style>
  .port {
    width: auto;
    height: auto;
    display: inline-flex;
    text-decoration: underline;
    text-decoration-color: var(--line);
    text-underline-offset: 4px;
  }
  h2 {
    font-size: 20px;
    line-height: 1.25;
    margin: 0;
    letter-spacing: -0.4px;
  }
  #lookup {
    color: var(--muted);
    font-size: 13px;
  }
  .stats {
    row-gap: 12px;
  }
  .stats .predicted {
    color: var(--accent);
  }
  .stats .stale {
    color: var(--muted);
  }
  .facts {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 14px;
    margin: 16px 0 0;
    padding-top: 14px;
    border-top: 1px solid var(--line);
    font-size: 12px;
  }
  .facts dt {
    color: var(--muted);
  }
  .facts dd {
    margin: 0;
    font-family: var(--mono);
    overflow-wrap: anywhere;
  }
  .track-flight {
    width: 100%;
    height: 34px;
    gap: 8px;
    margin-top: 14px;
    border: 1px solid var(--line);
    font-size: 13px;
    font-weight: 700;
    color: var(--accent);
  }
  .sources {
    margin: 12px 0 0;
    font-size: 11px;
    color: var(--muted);
  }
</style>
