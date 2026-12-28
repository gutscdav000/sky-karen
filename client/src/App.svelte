<script lang="ts">
  import { PlaneLanding, TowerControl } from "@lucide/svelte";
  import { onMount } from "svelte";
  import { Explorer } from "./state/explorer.svelte";
  import MapViewport from "./rendering/MapViewport.svelte";
  import FlightCard from "./features/flight-details/FlightCard.svelte";
  import FlightPanel from "./features/flight-mode/FlightPanel.svelte";
  import PanelToggle from "./features/flight-mode/PanelToggle.svelte";
  import { FlightPanels } from "./features/flight-mode/panels.svelte.ts";
  import FlightFilters from "./features/flight-filter/FlightFilters.svelte";
  import FlightSearch from "./features/flight-search/FlightSearch.svelte";
  import CameraControls from "./features/map-controls/CameraControls.svelte";
  import StylePicker from "./features/map-controls/StylePicker.svelte";
  import AltitudeLegend from "./features/map-controls/AltitudeLegend.svelte";
  import PlaybackBar from "./features/playback/PlaybackBar.svelte";
  import LiveLoading from "./features/live-loading/LiveLoading.svelte";
  import OverheadPanel from "./features/overhead/Overhead.svelte";
  import AirportBoardPage from "./features/airport-board/AirportBoard.svelte";
  import { Overhead } from "./features/overhead/overhead.svelte.ts";
  import {
    browserLocation,
    watchLocation,
  } from "./features/overhead/location.ts";
  import EmergencyAlerts from "./features/emergency/EmergencyAlerts.svelte";
  import EmergencyPanel from "./features/emergency/EmergencyPanel.svelte";
  import { Emergencies } from "./features/emergency/emergencies.svelte.ts";
  import { Chime, browserAudio } from "./features/emergency/chime.svelte.ts";
  import FollowAlerts from "./features/follow/FollowAlerts.svelte";
  import FollowPanel from "./features/follow/FollowPanel.svelte";
  import { Follows, browserStorage } from "./features/follow/follows.svelte.ts";
  import { nightDefault } from "./features/day-night/default.ts";
  import { COMPACT_QUERY } from "./compact.ts";
  import { sourceFor, type Flight } from "./data.ts";
  import { followVisibility } from "./data/live/visibility.ts";
  import type { Tracing } from "./telemetry/index.ts";
  import type { Bench } from "./bench/index.ts";
  let { tracing, bench }: { tracing?: Tracing; bench?: Bench } = $props();
  const app = new Explorer(
    sourceFor(location.search, { tracing, benchFetch: bench?.fetch }),
  );
  app.night = nightDefault(navigator, location.search);
  // ?probe: a read-only hook for the end-to-end check (tests/e2e/live-e2e.mjs).
  // It reads each flight's drawn position at the current playback time, and
  // which aircraft the renderer got in its last frame.
  const probing = new URLSearchParams(location.search).has("probe");
  const drawn = { frames: 0, icao24: [] as string[] };
  const ondraw = (list: readonly Flight[]) => {
    drawn.frames++;
    drawn.icao24 = list.map((f) => f.icao24);
  };
  if (probing)
    Object.assign(globalThis, {
      skyKarenProbe: {
        now: () => app.now,
        drawn: () => drawn,
        flights: () =>
          app.flights.map((f) => {
            const at = f.position(app.now);
            // lat and lon can be getters, which a spread does not copy.
            return {
              icao24: f.icao24,
              callsign: f.callsign,
              ...at,
              lat: at.lat,
              lon: at.lon,
            };
          }),
      },
    });
  let picker: FlightSearch;
  $effect(() => {
    const code = app.activeAirport?.code;
    if (!code) return;
    const url = new URL(location.href);
    if (url.searchParams.get("airport") === code) return;
    url.searchParams.set("airport", code);
    history.replaceState(history.state, "", url);
  });
  let search = $state<HTMLInputElement>();
  let searchPanel = $state<HTMLDivElement>();
  let controls = $state<HTMLDivElement>();
  // No polling while the tab is hidden (F-25); back from sleep or a
  // background tab, the source gets fresh data (B-4). Before connect(), so a
  // page that loads hidden makes no request.
  onMount(() => followVisibility(document, app.source));
  onMount(() => app.connect());
  // Emergency squawks (F-22): live sources only, and no sound in a benchmark.
  const emergencies =
    app.mode.kind === "sim" || bench
      ? undefined
      : new Emergencies(app, new Chime(browserAudio()));
  onMount(() => emergencies?.connect());
  onMount(() => emergencies?.chime.arm(window));
  // Followed aircraft (F-21): live sources only, not in a benchmark.
  const follows =
    app.mode.kind === "sim" || bench
      ? undefined
      : new Follows(app, { storage: browserStorage() });
  // Before connect(), so a page that loads hidden makes no request.
  onMount(() => follows && followVisibility(document, follows));
  onMount(() => follows?.connect());
  // The two lists open in the same place: one at a time.
  $effect(() => {
    if (follows?.open && emergencies) emergencies.open = false;
  });
  $effect(() => {
    if (emergencies?.open && follows) follows.open = false;
  });
  onMount(() => bench?.start(app));
  // "What just flew over me?": live aircraft only, and no prompt in a benchmark.
  const overhead = new Overhead(app);
  onMount(() =>
    app.mode.kind === "live" && !bench
      ? watchLocation(browserLocation(), (fix) => overhead.locate(fix))
      : undefined,
  );
  onMount(() => {
    const media = matchMedia(COMPACT_QUERY);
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
      app.board || // it covers the globe and has its own keys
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

<svelte:window onkeydown={key} onstorage={(e) => follows?.stored(e)} />
<MapViewport
  {app}
  {searchPanel}
  {controls}
  {tracing}
  ondraw={probing ? ondraw : undefined}
  segment={bench && (() => bench.segment())}
/>
<LiveLoading {app} />
<header>
  <strong>
    <svg viewBox="0 0 40 36">
      <path d="M1 14 39 1 16 34 15 21 32 7 11 18Z" />
    </svg>SkyKaren
  </strong>
  {#if app.mode.kind === "sim" && (!app.activeAirport || app.activeAirport.code === "TPA")}
    <button
      id="airport"
      title="Preview Tampa International Airport traffic at 14:32 UTC"
      disabled={!app.scene}
      onclick={() => app.previewTampa()}
    >
      TPA
    </button>
  {:else if !panels.active}
    <button
      id="airport-picker"
      title={app.activeAirport
        ? `${app.activeAirport.city} · Change airport`
        : "Find an airport"}
      onclick={() => picker.openAirports()}
    >
      <PlaneLanding size={17} aria-hidden="true" />
      {app.activeAirport?.code ?? "Airports"}
    </button>
  {/if}
  {#if app.mode.kind === "live"}
    <button
      id="board-open"
      title="Airport board: arrivals and departures"
      aria-label="Airport board: arrivals and departures"
      onclick={() => app.openBoard()}
    >
      <TowerControl size={17} aria-hidden="true" />
    </button>
  {/if}
  <aside><i></i>{app.source.label}</aside>
  {#if panels.active}<PanelToggle {app} {panels} />{/if}
</header>
<section>
  <FlightSearch bind:this={picker} {app} bind:search bind:searchPanel />
  <FlightFilters {app} />
  <FlightCard
    {app}
    {follows}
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
<AltitudeLegend {app} />
<OverheadPanel {app} {overhead} />
<PlaybackBar {app} />
{#if emergencies && follows}
  <!-- Flight mode has its own panels in this place. -->
  {#if app.mode.kind === "live"}
    <EmergencyPanel {app} {emergencies} />
    <FollowPanel {app} {follows} />
  {/if}
  <div id="alerts">
    <EmergencyAlerts {app} {emergencies} />
    <FollowAlerts {app} {follows} />
  </div>
{/if}
{#if app.board}<AirportBoardPage {app} />{/if}

<style>
  /* Over the top of the screen; one below the other, never overlapping. */
  #alerts {
    position: fixed;
    z-index: 10;
    top: 8px;
    left: 50%;
    translate: -50% 0;
    width: min(400px, calc(100vw - 20px));
    display: grid;
    gap: 8px;
    pointer-events: none;
  }
  #airport-picker {
    width: max-content;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0 10px;
  }
  #airport {
    width: 54px;
  }
  #board-open {
    width: 34px;
    min-height: 34px;
    flex-shrink: 0;
    color: var(--accent);
    border: 1px solid var(--line);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  #airport,
  #airport-picker {
    margin-left: auto;
    min-height: 34px;
    color: var(--accent);
    border: 1px solid var(--line);
    font-weight: 800;
    letter-spacing: 1px;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  @media (max-width: 430px) {
    header:has(#airport-picker) {
      gap: 8px;
    }
    #airport-picker {
      padding: 0 6px;
      letter-spacing: normal;
    }
    #airport-picker :global(svg) {
      display: none;
    }
    header:has(#airport-picker) aside {
      font-size: 10px;
    }
  }
  @media (max-width: 350px) {
    header:has(#airport-picker) strong svg {
      display: none;
    }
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
