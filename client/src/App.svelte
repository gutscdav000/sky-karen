<script lang="ts">
  import { onMount } from "svelte";
  import { Explorer } from "./state/explorer.svelte";
  import MapViewport from "./rendering/MapViewport.svelte";
  import FlightCard from "./features/flight-details/FlightCard.svelte";
  import FlightPanel from "./features/flight-mode/FlightPanel.svelte";
  import PanelToggle from "./features/flight-mode/PanelToggle.svelte";
  import { FlightPanels } from "./features/flight-mode/panels.svelte.ts";
  import FlightSearch from "./features/flight-search/FlightSearch.svelte";
  import CameraControls from "./features/map-controls/CameraControls.svelte";
  import StylePicker from "./features/map-controls/StylePicker.svelte";
  import PlaybackBar from "./features/playback/PlaybackBar.svelte";
  import LiveLoading from "./features/live-loading/LiveLoading.svelte";
  import { sourceFor } from "./data.ts";
  const app = new Explorer(sourceFor(location.search));
  // ?probe: a read-only hook for the end-to-end check (tests/e2e/live-e2e.mjs).
  // It reads each flight's drawn position at the current playback time.
  if (new URLSearchParams(location.search).has("probe"))
    Object.assign(globalThis, {
      skyKarenProbe: {
        now: () => app.now,
        flights: () =>
          app.flights.map((f) => ({
            icao24: f.icao24,
            callsign: f.callsign,
            ...f.position(app.now),
          })),
      },
    });
  let search = $state<HTMLInputElement>();
  let searchPanel = $state<HTMLDivElement>();
  let controls = $state<HTMLDivElement>();
  onMount(() => app.connect());
  onMount(() => {
    const media = matchMedia("(max-width:759px), (max-height:550px)");
    const change = () => {
      app.collapsed = app.compact = media.matches;
    };
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  });
  // Small screens in flight mode: the header toggle shows the details card or
  // the flight history, one at a time (styles/global.css lays them out).
  const panels = new FlightPanels();
  const togglePanels = $derived(app.compact && app.mode.kind === "flight");
  $effect.pre(() => panels.sync(togglePanels));
  $effect(() => {
    if (panels.active)
      document.body.dataset.flightPanels = panels.shown ?? "none";
    else delete document.body.dataset.flightPanels;
  });
  $effect(() => {
    document.body.dataset.style = app.style;
    app.scene?.setStyle(app.style);
  });
  function key(e: KeyboardEvent) {
    if (
      e.target instanceof HTMLInputElement ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey
    )
      return;
    const actions: Record<string, () => void> = {
      "/": () => search?.focus(),
      Escape: () => {
        if (app.chasing) app.chase(false);
        else if (app.mode.kind === "flight") app.untrack();
      },
      ArrowLeft: () => app.scene?.rotate(24, 0),
      ArrowRight: () => app.scene?.rotate(-24, 0),
      ArrowUp: () => app.scene?.rotate(0, 24),
      ArrowDown: () => app.scene?.rotate(0, -24),
      "+": () => app.scene?.zoom(1.2),
      "=": () => app.scene?.zoom(1.2),
      "-": () => app.scene?.zoom(1 / 1.2),
    };
    if (e.key === " " && e.target === document.body) {
      e.preventDefault();
      app.togglePlay();
    }
    if (Object.hasOwn(actions, e.key)) {
      e.preventDefault();
      actions[e.key]();
    }
  }
</script>

<svelte:window onkeydown={key} />
<MapViewport {app} {searchPanel} {controls} />
<LiveLoading {app} />
<header>
  <strong>
    <svg viewBox="0 0 40 36">
      <path d="M1 14 39 1 16 34 15 21 32 7 11 18Z" />
    </svg>SkyKaren
  </strong>
  {#if app.mode.kind === "sim"}
    <button
      id="airport"
      title="Preview Tampa International Airport traffic at 14:32 UTC"
      disabled={!app.scene}
      onclick={() => app.previewTampa()}
    >
      TPA
    </button>
  {/if}
  <aside><i></i>{app.source.label}</aside>
  {#if panels.active}<PanelToggle {app} {panels} />{/if}
</header>
<section>
  <FlightSearch {app} bind:search bind:searchPanel />
  <FlightCard
    {app}
    shown={panels.shows("info")}
    onclose={panels.active ? () => panels.hide("info") : undefined}
  />
  <FlightPanel
    {app}
    shown={panels.shows("history")}
    collapsible={panels.active}
    expanded={panels.expanded}
    ontoggle={() => panels.toggleExpanded()}
  />
</section>
<CameraControls {app} bind:controls />
<StylePicker {app} />
<PlaybackBar {app} />

<style>
  #airport {
    margin-left: auto;
    width: 54px;
    min-height: 34px;
    color: var(--accent);
    border: 1px solid var(--line);
    font-weight: 800;
    letter-spacing: 1px;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  @media (max-width: 370px) {
    header {
      gap: 6px;
    }
    #airport {
      width: 46px;
    }
  }
</style>
