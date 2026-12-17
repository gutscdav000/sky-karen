<script lang="ts">
  import { Plane, ChevronDown, ChevronUp, X } from "@lucide/svelte";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app }: { app: Explorer } = $props();
  const f = $derived(app.selected);
  const route = $derived(f?.route);
  const now = $derived(f?.position(app.second));
  const phase = $derived(f?.plan?.progress(app.second) ?? 0);
</script>

{#if f && now}
  <article class="panel" class:collapsed={app.collapsed} hidden={!app.open}>
    <div class="identity">
      <div class="badge"><Plane /></div>
      <div>
        <h2>{f.callsign}</h2>
        <small>{f.meta?.airline ?? ""}</small>
      </div>
      <div class="summary">
        {route ? `${route.from.code} → ${route.to.code}` : ""}
      </div>
      <button
        title="Toggle details"
        aria-expanded={!app.collapsed}
        onclick={() => (app.collapsed = !app.collapsed)}
      >
        {#if app.collapsed}<ChevronDown size={18} />{:else}<ChevronUp
            size={18}
          />{/if}
      </button>
      <button title="Close details" onclick={() => (app.open = false)}>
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
          <div class="track">
            <div style:width={phase * 100 + "%"}><Plane size={18} /></div>
          </div>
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
      {/if}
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
</style>
