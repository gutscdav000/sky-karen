<script lang="ts">
  import type { Explorer } from "../../state/explorer.svelte";
  import { loadingText } from "./loading.ts";
  let { app }: { app: Explorer } = $props();
  // Live mode only, until the source draws up-to-date aircraft, and while the
  // server is full, even over older aircraft: also in flight mode. It never
  // takes input: the globe keeps rendering and reacting behind it.
  const full = $derived(app.feed?.status === "capacity");
  const shown = $derived(
    (app.mode.kind === "live" && app.feed?.ready === false) ||
      (app.mode.kind !== "sim" && full),
  );
  const text = $derived(app.feed ? loadingText(app.feed) : undefined);
  let since = $state(0);
  let now = $state(0);
  $effect(() => {
    if (!shown) return;
    since = now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const elapsed = $derived(Math.max(0, Math.floor((now - since) / 1000)));
</script>

{#if shown && text}
  <div
    id="live-loading"
    class="panel"
    role="status"
    aria-live="polite"
    data-state={text.state}
  >
    <span class="pulse" aria-hidden="true"></span>
    <p>
      <strong>{text.title}</strong>
      <span class="detail">{text.detail}</span>
    </p>
    <time aria-label="Waiting for {elapsed} seconds">{elapsed} s</time>
  </div>
{/if}

<style>
  #live-loading {
    left: 50%;
    top: 38%;
    transform: translate(-50%, -50%);
    z-index: 4;
    width: min(380px, calc(100% - 32px));
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 18px;
    pointer-events: none;
  }
  p {
    margin: 0;
    display: grid;
    gap: 3px;
    min-width: 0;
    flex: 1;
  }
  strong {
    font-size: 14px;
  }
  .detail {
    color: var(--muted);
    font-size: 12px;
    line-height: 1.35;
    text-wrap: balance;
  }
  time {
    color: var(--muted);
    font: 700 12px var(--mono);
    white-space: nowrap;
  }
  .pulse {
    flex: none;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 60%, transparent);
    animation: pulse 1.6s ease-out infinite;
  }
  [data-state="error"] .pulse {
    background: #ff8a80;
    animation: none;
  }
  [data-state="stale"] .pulse,
  [data-state="capacity"] .pulse {
    background: #ffc16a;
  }
  @keyframes pulse {
    to {
      box-shadow: 0 0 0 12px transparent;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
    }
  }
  @media (max-width: 759px), (max-height: 550px) {
    #live-loading {
      top: 42%;
      padding: 12px 14px;
      gap: 12px;
    }
  }
</style>
