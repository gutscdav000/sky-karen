<script lang="ts">
  import {
    Check,
    ChevronDown,
    ChevronUp,
    History,
    Link,
    Plane,
    Star,
    X,
  } from "@lucide/svelte";
  import type { DetailsResult } from "../../data.ts";
  import { EMERGENCIES, REPORTED_ONLY } from "../../domain/emergency.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  import {
    DASH,
    altitudeFt,
    flightLevel,
    knots,
    motionLabel,
    peekStats,
    routeCodes,
    sourcesLine,
    text,
    verticalRate,
  } from "./format.ts";
  import { SheetDrag } from "./sheet.svelte.ts";
  import { groundLabel } from "../../domain/ground.ts";
  import type { Follows } from "../follow/follows.svelte.ts";
  import { MAX_FOLLOWED } from "../follow/list.ts";
  import { writeView } from "../share/link.ts";
  let {
    app,
    follows,
    shown = true,
    onclose,
  }: {
    app: Explorer;
    /** The follow list; without one the card has no follow button. */
    follows?: Follows;
    /** False hides the card (the compact flight mode toggle). */
    shown?: boolean;
    /** Replaces closing the details, for example to hide it in the toggle. */
    onclose?: () => void;
  } = $props();
  const f = $derived(app.selected);
  const live = $derived(!!app.chosen?.telemetry);
  const now = $derived(f?.position(app.second));
  const replay = $derived(
    app.mode.kind === "flight" &&
      app.mode.icao24 === f?.icao24 &&
      app.scrub?.phase !== "live"
      ? app.scrub
      : undefined,
  );
  const followed = $derived(!!f && !!follows?.has(f.icao24));
  const followLabel = $derived(
    followed
      ? "Unfollow"
      : follows?.full
        ? `Follow: the list is full (${MAX_FOLLOWED})`
        : "Follow: show its takeoffs and landings",
  );
  const report = $derived(
    replay
      ? {
          altitude: replay.ground ? undefined : replay.position.altitude,
          speed: replay.position.speed,
          onGround: replay.ground,
          verticalRate: undefined,
          motion: undefined,
          positionSource: "History",
        }
      : f?.telemetry?.(app.second),
  );
  // Live flights: details from the source, loaded once per selected address.
  // A filter that hides the aircraft and shows it again loads nothing.
  const icao24 = $derived(app.chosen?.icao24);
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
  // The code is about now, not about a replayed time.
  const emergency = $derived(replay ? undefined : f?.emergency);
  const phase = $derived(f?.plan?.progress(app.second) ?? 0);
  const typeText = $derived(
    text(details?.typeName ?? details?.typeCode ?? f?.meta?.model),
  );
  const operator = $derived(
    live ? (details?.operator ?? "") : (f?.meta?.airline ?? ""),
  );
  const codes = $derived(routeCodes(route));
  // The bottom sheet's peek line (compact screens): route, altitude, speed.
  const ground = $derived(
    report?.onGround
      ? groundLabel({
          speed: report.speed,
          stale: !!replay || report.motion === "stale",
        })
      : undefined,
  );
  const stats = $derived(
    report
      ? peekStats(report.altitude, report.speed, ground)
      : now
        ? peekStats(now.altitude, now.speed)
        : "",
  );
  /** True for a moment after the link to this view was copied. */
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  async function copyLink() {
    const url = new URL(location.href);
    url.hash = writeView(app.sharedView());
    try {
      await navigator.clipboard.writeText(url.href);
    } catch {
      // No clipboard (an insecure origin): the address bar has the link.
      history.replaceState(history.state, "", url);
      return;
    }
    copied = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = false), 1500);
  }
  // Compact screens: drag or tap the peek row to open or close the sheet.
  const drag = new SheetDrag();
  /** True from the end of a drag to the next press: its click is no tap. */
  let dragged = false;
  function press(e: PointerEvent) {
    dragged = false;
    if (!app.compact || e.button > 0) return;
    if ((e.target as Element).closest("button")) return;
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    drag.down(e.pointerId, e.clientY, e.timeStamp);
  }
  function release(e: PointerEvent) {
    const result = drag.up(e.pointerId, e.clientY, e.timeStamp, app.collapsed);
    if (typeof result !== "boolean") return;
    dragged = true;
    app.collapsed = result;
  }
  function tap(e: MouseEvent) {
    if (!app.compact || (e.target as Element).closest("button")) return;
    if (dragged) dragged = false;
    else app.collapsed = !app.collapsed;
  }
  /**
   * Publish the sheet's height as --sheet on the body, so the camera toolbar
   * rides on the sheet's top edge (styles/global.css), and fit the camera to
   * the map left between them.
   */
  function sheetHeight(el: HTMLElement) {
    let last = -1;
    const publish = () => {
      const h = el.offsetHeight;
      if (Math.abs(h - last) < 1) return;
      last = h;
      document.body.style.setProperty("--sheet", h + "px");
      if (app.compact) app.scene?.layoutCamera();
    };
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    publish();
    return () => {
      observer.disconnect();
      document.body.style.removeProperty("--sheet");
      if (app.compact) app.scene?.layoutCamera();
    };
  }
</script>

{#if f && now}
  <article
    class="panel"
    class:collapsed={app.collapsed}
    class:dragging={drag.active}
    hidden={!app.open || !shown}
    style:translate={drag.offset ? `0 ${drag.offset}px` : undefined}
    {@attach sheetHeight}
  >
    <div
      class="identity"
      role="presentation"
      onpointerdown={press}
      onpointermove={(e) => drag.move(e.pointerId, e.clientY, app.collapsed)}
      onpointerup={release}
      onpointercancel={() => drag.cancel()}
      onclick={tap}
    >
      <span class="grip" aria-hidden="true"></span>
      {#if emergency}<div class="badge code">{emergency}</div>
      {:else}<div class="badge"><Plane /></div>{/if}
      <div class="title">
        <h2>{f.callsign}</h2>
        <small class="operator">{operator}</small>
        <small class="peek">
          {#if codes}<span class="summary">{codes}</span>
          {:else if operator}<span>{operator}</span>{/if}
          {#if stats}<span>{stats}</span>{/if}
        </small>
      </div>
      {#if follows}
        <button
          id="follow"
          title={followLabel}
          aria-label={followLabel}
          aria-pressed={followed}
          disabled={!followed && follows.full}
          onclick={() => follows.toggle(f.icao24, f.callsign)}
        >
          <Star size={18} fill={followed ? "currentColor" : "none"} />
        </button>
      {/if}
      <button
        id="copy-link"
        title={copied ? "Link copied" : "Copy link to this view"}
        aria-label={copied ? "Link copied" : "Copy link to this view"}
        onclick={copyLink}
      >
        {#if copied}<Check size={18} />{:else}<Link size={18} />{/if}
      </button>
      <button
        title="Toggle details"
        aria-label={app.collapsed ? "Show details" : "Hide details"}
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
      {#if emergency}
        <p id="squawk-notice">
          <b>{emergency} · {EMERGENCIES[emergency].name}</b>
          {EMERGENCIES[emergency].explanation}
          {REPORTED_ONLY}
        </p>
      {/if}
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
              {#if ground}
                {ground}
              {:else}
                {altitudeFt(report.altitude)} <em>ft</em>
              {/if}
            </strong>
          </div>
          <div>
            <span title="Altitude in hundreds of feet">
              Flight level
            </span><strong id="fl">{flightLevel(report.altitude)}</strong>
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
              {replay
                ? replay.phase === "gap"
                  ? "Between flights"
                  : replay.phase === "join"
                    ? "Toward live"
                    : "Replay"
                : motionLabel(report.motion)}
            </strong>
          </div>
          <div>
            Source<strong id="src">{report.positionSource ?? DASH}</strong>
          </div>
        </div>
        <dl class="facts">
          <dt title="Unique aircraft address">ICAO 24</dt>
          <dd>{f.icao24}</dd>
          <dt>Registration</dt>
          <dd id="reg">{text(details?.registration)}</dd>
          <dt>Type</dt>
          <dd id="type" class="wide">{typeText}</dd>
          <dt class="squawk-row" title="Transponder code">Squawk</dt>
          <dd class="squawk-row" id="squawk">
            {replay ? DASH : text(f.squawk)}
          </dd>
          <dt class="operator-row">Operator</dt>
          <dd class="operator-row">{text(details?.operator)}</dd>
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
            <History size={16} /> View flight history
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
  /* Four buttons in a narrow card: closer together, so the badge keeps its size. */
  @media (min-width: 760px) and (min-height: 551px) {
    .identity button + button {
      margin-left: -7px;
    }
  }
  /* Landscape phones: the narrowest card. */
  @media (max-height: 550px) and (min-width: 560px) {
    h2 {
      font-size: 15px;
    }
  }
  #follow[aria-pressed="true"] {
    color: var(--accent);
  }
  .code {
    flex: none;
    background: var(--emergency);
    color: #1c0508;
    font: 700 12px var(--mono);
  }
  #squawk-notice {
    margin: 14px 0 0;
    padding: 9px 11px;
    border: 1px solid var(--emergency);
    border-radius: 10px;
    background: color-mix(in srgb, var(--emergency) 12%, transparent);
    font-size: 12px;
    line-height: 1.4;
  }
  #squawk-notice b {
    display: block;
    color: var(--emergency);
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
  /* The bottom sheet (portrait phones) is short, so the map stays in view and
     its details fit without scrolling: three stats and two facts to a row. The
     operator is already under the callsign, and an emergency code has its
     notice. */
  @media (max-width: 559px), (max-width: 759px) and (min-height: 551px) {
    #lookup {
      margin: 8px 0;
    }
    .stats:has(#fl) {
      grid-template-columns: repeat(3, auto);
      justify-content: space-between;
      gap: 10px 8px;
      font-size: 11px;
    }
    .stats:has(#fl) div {
      text-align: left;
    }
    .stats:has(#fl) div:last-child strong {
      justify-content: start;
    }
    .facts {
      grid-template-columns: auto 1fr auto auto;
      gap: 5px 12px;
      margin-top: 10px;
      padding-top: 9px;
    }
    .facts .wide {
      grid-column: 2 / -1;
    }
    .facts .squawk-row,
    .facts .operator-row {
      display: none;
    }
    .sources {
      margin-top: 8px;
      font-size: 10px;
    }
    .track-flight {
      height: 40px;
      margin-top: 8px;
    }
  }
</style>
