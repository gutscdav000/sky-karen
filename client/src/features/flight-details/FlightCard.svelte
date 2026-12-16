<script lang="ts">
  import { Plane, ChevronDown, ChevronUp, X } from "@lucide/svelte";
  import { progress, altitude, city } from "../../data.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app }: { app: Explorer } = $props();
  const f = $derived(app.selected);
  const phase = $derived(progress(f, app.second));
</script>

<article class="panel" class:collapsed={app.collapsed} hidden={!app.open}>
  <div class="identity">
    <div class="badge"><Plane /></div>
    <div>
      <h2>{f.id}</h2>
      <small>{f.airline}</small>
    </div>
    <div class="summary">{f.from} → {f.to}</div>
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
    <div class="route">
      <div>
        <button
          class="port"
          title="Zoom to {city(f.from)}"
          onclick={() => app.airport(f.from)}
        >
          <b>{f.from}</b>
        </button><small>{city(f.from)}</small>
      </div>
      <div class="track">
        <div style:width={phase * 100 + "%"}><Plane size={18} /></div>
      </div>
      <div>
        <button
          class="port"
          title="Zoom to {city(f.to)}"
          onclick={() => app.airport(f.to)}
        >
          <b>{f.to}</b>
        </button><small>{city(f.to)}</small>
      </div>
    </div>
    <div class="stats">
      <div>
        Altitude<strong id="alt">
          {altitude(f, phase).toLocaleString("en-US")} <em>ft</em>
        </strong>
      </div>
      <div>Ground speed<strong>{f.speed} <em>kt</em></strong></div>
    </div>
    <div class="model"><Plane size={18} />{f.model}</div>
  </div>
</article>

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
