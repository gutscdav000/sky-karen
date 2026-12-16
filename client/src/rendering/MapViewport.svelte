<script lang="ts">
  import { onMount } from "svelte";
  import type { Explorer } from "../state/explorer.svelte";
  import { gestures } from "./gestures.ts";
  let {
    app,
    controls,
    searchPanel,
  }: {
    app: Explorer;
    controls?: HTMLDivElement;
    searchPanel?: HTMLDivElement;
  } = $props();
  let host: HTMLElement, overlay: HTMLCanvasElement;
  let failed = $state(false);
  function bounds() {
    if (!app.compact || !controls || !searchPanel) return;
    const landscape = innerHeight <= 550 && innerWidth >= 560;
    return {
      left: landscape ? 214 : 12,
      right: innerWidth - (landscape ? 64 : 12),
      top: landscape ? 58 : searchPanel.getBoundingClientRect().bottom + 6,
      bottom: controls.getBoundingClientRect().top - 6,
    };
  }
  $effect(() => {
    void app.open;
    void app.collapsed;
    app.scene?.layoutCamera();
  });
  onMount(() => {
    let alive = true,
      cleanup = () => {};
    import("./scene.ts")
      .then(({ createScene }) => {
        if (!alive) return;
        const scene = createScene(host, overlay, bounds);
        app.scene = scene;
        scene.resize();
        scene.reset(app.chasing, app.selected);
        const detach = gestures(host, scene, (f) => app.select(f));
        const observer = new ResizeObserver(() => scene.resize());
        observer.observe(host);
        let last = performance.now(),
          handle = 0;
        function frame(now: number) {
          handle = requestAnimationFrame(frame);
          if (now - last < 30) return;
          const angle = scene.render(
            app.tick((now - last) / 1000),
            app.selected,
          );
          last = now;
          if (!app.chasing) app.tilt = Math.round(angle);
        }
        handle = requestAnimationFrame(frame);
        cleanup = () => {
          cancelAnimationFrame(handle);
          observer.disconnect();
          detach();
          scene.dispose();
          app.scene = undefined;
        };
      })
      .catch((e) => {
        console.error(e);
        failed = true;
      });
    return () => {
      alive = false;
      cleanup();
    };
  });
</script>

<main id="map" aria-label="Interactive flight map" bind:this={host}>
  <canvas id="traffic" bind:this={overlay}></canvas>
  {#if failed}<p class="warning" role="alert">
      Fusion could not start. Check WebGL 2 support and reload.
    </p>{/if}
</main>
