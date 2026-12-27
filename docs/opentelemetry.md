# OpenTelemetry tracing

Sky Karen can trace a request from the browser through the Rust server and
export the spans to Grafana Cloud Tempo. Tracing is off by default. When it
is off, there is no exporter, no extra span and no extra network call.

## What a trace shows

One `/api/v1/live` poll is one trace. The OpenSky poll that produced the data
is a separate trace, because the server polls OpenSky on its own schedule and
not inside the request. The request's store read links to that trace.

```text
Trace A: one client poll                       Trace B: one OpenSky poll
browser live.poll  bbox, result, epoch, rows   live.poll       lane, kind, cost
├ browser GET /api/v1/live  status             ├ opensky.states  rows, credits_remaining
│ └ server GET /api/v1/live  status, live.*    └ store.ingest    epoch, accepted, stale
│   ├ live.wait_for_current                          ▲
│   └ store.read  epoch ── span link ────────────────┘
├ body.read  body.chars                        (downloading the body)
├ body.parse                                   (JSON.parse)
├ clock.observe
├ store.apply  upserted, removed
├ model.ingest
└ rebuild
```

`store.ingest` of a global poll includes computing the statistics that
`GET /api/v1/stats` serves. The dashboard's own requests are separate
`GET /api/v1/stats` spans.

The page's first load is one more trace, from the navigation to the first
up-to-date aircraft drawn. Its first poll is that load's `live.poll`, so the
server's spans for the first `/live` appear in it too:

```text
Trace C: the first load
page.load  ready, url.path         navigation → the live source first reports `ready`
├ document                         the HTML request (Navigation Timing)
├ tracing.load                     loading the SDK chunk: tracing's own cost
└ live.poll  …                     the first poll, as in trace A, with the server's spans
```

`page.load` starts at the navigation, from the browser's timing entries, and
ends when the source first publishes `ready`: the moment the loading overlay
closes. A load that never gets there ends after two minutes with
`ready = false`. Later polls are roots of their own traces (trace A).

Without browser tracing, the server span is a trace root, or a child of any
caller that sends a W3C `traceparent` header.

## Design: traced adapters, no span code in the logic

The code has ports: traits in Rust, interfaces in TypeScript, each with a
real adapter. A span is added by a second adapter, `Traced<Name>`. It
implements the same port, holds the real adapter, forwards every call
unchanged and only opens a span around it. When tracing is on, the wiring
(`server/src/setup.rs`) passes the traced adapter instead of the real one.
The domain, the live service, the handlers and the plain adapters contain no
span code.

```rust
impl<S: TraceSource> TraceSource for TracedTraceSource<S> {
    fn trace(&self, icao24: Icao24, span: TraceSpan) -> BoxFuture<'_, …> {
        let request = tracing::info_span!("adsblol.trace", icao24 = %icao24, found = Empty);
        let sent = self.inner.trace(icao24, span).instrument(request.clone());
        Box::pin(async move { let result = sent.await; /* record found or error */ result })
    }
}
```

Two places are not ports and use middleware instead:

- **The request span.** A `tower-http` `TraceLayer` with our own span
  constructor (`server/src/telemetry/http.rs`). It reads `traceparent` and
  makes the request span a child of the browser's span. It records the
  visitor's IP as `client.address`: Cloudflare's `CF-Connecting-IP` header in
  production (the connection itself comes from the proxy), the connection's
  address in a local run. A handler adds facts
  to its response as a plain extension (`LiveResponse` for `/live`: full or
  delta, body size), and the layer records them. Handlers never touch spans.
- **The exporter.** `tracing-opentelemetry` turns `tracing` spans into
  OpenTelemetry spans. Code that logs with `tracing::info!` inside a span
  becomes an event on that span.

### Server ports and their traced adapters

| Port | Real adapter | Traced adapter | Span |
| --- | --- | --- | --- |
| `live::StatesSource` | `opensky::Client` | `TracedStatesSource` | `live.poll` (root) → `opensky.states` |
| `live::LiveData` | `LockedData` (store + trails) | `TracedLiveData` | `store.ingest` under `live.poll` |
| `api::LiveFeed` | `LiveService` | `TracedLiveFeed` | `store.read` (links to its poll), `live.wait_for_current` |
| `api::LiveTrail` | `LiveService` | `TracedLiveTrail` | `live.trail` |
| `api::LiveLookup` | `LiveService` | `TracedLiveLookup` | `live.lookup` |
| `api::TraceSource` | `adsblol::Client` | `TracedTraceSource` | `adsblol.trace` |
| `api::RouteSource` | `adsblol::Client` | `TracedRouteSource` | `adsblol.routeset` |

`StatesSource::states` takes the governor's `Poll`, so the poll span records
the governor's decision: lane, kind and cost. The poll is two port calls,
`states` and then `ingest`. `PollSpans`, shared by the two traced adapters,
keeps the `live.poll` span open between them, one slot per lane. A lane has
at most one poll in flight. It also remembers which poll produced each recent
epoch, which is how `store.read` links to it.

A cache in front of ADSB.lol is not a port. A hit shows as a request with no
`adsblol.*` child span.

## Server configuration

| Variable | Meaning |
| --- | --- |
| `OTEL_TRACES_EXPORTER` | `otlp` turns tracing on. Unset or `none`: off. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP base URL. Spans go to `<endpoint>/v1/traces`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Secret. `Authorization=Basic%20<base64 of instance_id:token>` for Grafana Cloud. |
| `OTEL_TRACES_SAMPLER_ARG` | Share of server-started traces kept, 0 to 1 (default 1). |

For Grafana Cloud, the endpoint is the stack's OTLP gateway, for example
`https://otlp-gateway-prod-us-east-2.grafana.net/otlp`. The token is an
access policy token with the `traces:write` scope. The endpoint and headers
are kept in `server/.env.prd.enc` (SOPS) and in the git-ignored
`server/.env`. The SOPS file also sets `OTEL_TRACES_EXPORTER=otlp`, so
production (and `just serve-prd`) traces every request; `server/.env` does
not. To trace in dev:

```sh
OTEL_TRACES_EXPORTER=otlp just serve       # dev, with server/.env
```

The exporter batches spans on its own thread and sends them as protobuf
through the crate's own `reqwest` on the tokio runtime. On shutdown the
server sends the spans still queued. Only spans from the `sky_karen` crate at
info level or above are exported, whatever `RUST_LOG` says, so the exporter
never traces its own requests.

## Browser

The browser cannot hold the Grafana token: anything in the JavaScript bundle
is public. So the browser posts its spans to the server instead, at
`POST /api/relay` (same origin, outside the `/api/v1` contract). The
server forwards each export to the same OTLP endpoint and adds the secret
headers itself. The relay:

- has a neutral path, because ad and tracker blockers drop requests to
  paths like `/otel/` or `/v1/traces` (the page then shows
  `ERR_BLOCKED_BY_CLIENT` and no browser spans arrive);
- exists only while server tracing is on;
- accepts OTLP/HTTP protobuf or JSON bodies up to 1 MiB;
- accepts posts from the page only: `Sec-Fetch-Site` must be `same-origin`,
  or, from a browser that does not send it, `Origin` must match `Host`. A
  post with neither header (curl, a script) gets 403: a browser sends
  `Origin` with every `POST` a page makes;
- forwards at most 30 exports a minute from one client address (the same
  address the request span records as `client.address`) and 120 a minute in
  total. It counts at most 1024 addresses at once; one more evicts the
  address whose minute began first;
- decides all of this from the headers, and reads the body only of a post it
  will forward;
- gets no request span of its own.

How the browser side works:

- **SDK.** The OpenTelemetry JS web SDK runs in the page and creates spans
  just like the server SDK does. A batch processor exports them as OTLP/HTTP.
- **Traced fetch.** The API client takes a `Fetch` port; the traced one
  gives every request a client span, and requests to `/api/v1/*` carry a
  `traceparent` header: `00-<trace id>-<span id of the fetch span>-<flags>`.
  `window.fetch` itself is not patched. The request span ends when the
  headers arrive; the response's `json()` adds `body.read` (the download)
  and `body.parse` (`JSON.parse`) beside it. For a large `/live` snapshot
  these are most of the poll's time. Validating the parsed body is not a
  port: it is the gap between `body.parse` and `clock.observe`.
- **Propagation.** The server's request span reads that header and becomes a
  child of the browser's fetch span. That header is the only link between
  the two sides.
- **Sampling.** The last header field is the sampled flag. The server's
  sampler is parent-based: a trace the browser started keeps the browser's
  decision, whatever `OTEL_TRACES_SAMPLER_ARG` says.

### Turning it on in the browser

Add `?trace=1` (or `?trace`) to the page URL, with server tracing on. Without
it, `client/src/main.ts` loads nothing: the SDK and the traced adapters sit in
a separate chunk (`telemetry/otel.ts`, about 17 KB gzipped) that is imported
only when the flag is set, before the app mounts, so the first poll is traced
too. The page posts its spans to the relay, never to Grafana.

### Browser ports and their traced adapters

The same design as the server: `client/src/data/select.ts` passes traced
adapters in place of the real ones, and the logic has no span code.

| Port | Real adapter | Traced adapter | Span |
| --- | --- | --- | --- |
| `Fetch` (the `ApiClient`'s) | `window.fetch`, or the mock | `tracedFetch` | `GET /api/v1/live`, `GET /api/v1/aircraft/{icao24}/…` |
| `LiveApi` (`live`) | `ApiClient` | `tracedLivePorts` | `live.poll` (root) |
| `onPoll` | `LiveSource` | `tracedLivePorts` | ends `live.poll`: result, epoch, full, rows |
| `PollSteps` | `LiveSource` | `tracedLivePorts` | `clock.observe`, `store.apply`, `model.ingest`, `rebuild` |
| `publish` (feed state) | `LiveSource` | `tracedLivePorts` | ends `page.load` at the first `ready` |

`LiveSource` builds its ports (`LivePorts`) and passes them through the
`wrap` option before the poller gets them. A poll is two port calls, as on
the server: `live` sends the request and `onPoll` receives the result, so the
traced adapter keeps `live.poll` open between them (the poller has one
request in flight at a time). The context is passed explicitly with
`context.with` and a `StackContextManager`; there is no zone.js. That is
enough because the API client calls `fetch` before its first `await`, and
`onPoll` runs the steps synchronously.

### Frame telemetry

The polls above happen every 10 to 30 seconds; drawing happens every frame,
up to 60 times a second (30 when the frame loop caps itself, see below), for
every aircraft. A span per frame would be far too
many, so with `?trace=1` each stage of a frame feeds a histogram in memory
(fixed size, no allocation per frame, percentiles within 6.25 %), and one
`frame.window` span summarises every 10 s. A window also ends when the view
changes or the page is hidden, so it describes one view.

| Stage | Port | Real adapter | What it covers |
| --- | --- | --- | --- |
| `frame` | `FrameTelemetry.frame` | the rAF callback in `MapViewport.svelte` | the whole drawn frame |
| `model.frame` | `LivePorts.drawStates` | `LiveSource` | on the main thread: the motion model for every aircraft (`MotionModel.draw`); with the motion worker: taking the newest worker frame and asking for the next |
| `convert` | `SceneSteps.convert` | `GlobeJets.convert` | pass 1: each aircraft's position at t, as a globe point; a live source's in bulk from its `FleetFrame` |
| `instances` | `SceneSteps.instances` | `GlobeJets.place` | pass 2: cull, one jet per screen cell, pose, mark the used range for upload |
| `overlay` | `SceneSteps.overlay` | `annotate` | the 2D overlay over the globe |
| `map` | `SceneSteps.map` | `local.draw` | the close-up map, which draws every aircraft itself |
| `render` | `SceneSteps.render` | `renderer.render` | three.js uploads the marked instance ranges and draws the globe |
| `other` | — | — | the frame's time outside every stage |

The measured adapters (`client/src/telemetry/frames.ts`) time each call and
record a stage's own time: `convert` excludes the motion model that its first
`fleetFrame` or position call runs. MapLibre's own drawing runs in its own
animation frame, outside these stages; the blocking numbers include it.

Two more series use the same `<name>.p50_ms` attributes but are not part of
`frame`, so `other` does not include them:

| Series | Port | What it records |
| --- | --- | --- |
| `model.worker` | `LivePorts.workerDraw` | the motion worker's `MotionModel.draw` time of each frame put to use, measured in the worker; absent on the main-thread path |
| `model.age` | `LivePorts.drawStates` | per frame, the time asked for minus the time the positions were drawn for (`MotionFrame.serverNow`), at least 0: 0 on the main thread, up to about one frame interval with the worker |

With the worker, a frame's cost on the main thread is `frame`; the worker's
draw runs at the same time on another core. See
[client/README.md](../client/README.md#motion-worker).

A `frame.window` span carries:

- `view` (globe, region, map, chase), `aircraft` (the most in the window),
  `frames`, `frames.dropped` (more than 50 ms after the previous frame),
  `frames.capped` (frames drawn while the loop was capped to 30 fps) and
  `frame.rate.mode` (`auto`, or `30` or `60` when `?fps=` forces the rate),
  `motion.mode` (`main` or `worker`: where the motion model ran; live
  sources only);
- for every stage that ran and for `frame.interval` (the gap between drawn
  frames): `<stage>.p50_ms`, `.p95_ms`, `.p99_ms`, `.max_ms`, `.count`;
- `blocking.count`, `blocking.ms`, `blocking.max_ms` and `blocking.source`:
  long animation frames on Chromium (desktop and Android), long tasks on
  older browsers, absent on Safari;
- `heap.used_mb` (Chromium), `viewport`, `device.pixel_ratio`.

Every client span's resource also names the build (`service.version`, the
commit; `dev` outside the release build), the browser
(`user_agent.original`, `browser.mobile`) and an optional label from the URL:
`?trace=1&label=pixel-worker` sets `app.label`, to tell runs apart.

Benchmark mode (`?bench=1`, see [client/README.md](../client/README.md#benchmark))
turns tracing on and uses the same telemetry: the runner marks segments
through `FrameContext.segment`, one per fleet size × camera phase. A segment
is one window, whatever its length and view, and becomes a `bench.phase` span
instead of `frame.window`: the same attributes, plus `bench.run_id`,
`bench.fleet`, `bench.phase` (globe, region, map, chase), `bench.seed`, `bench.stats`,
`map.status` and `app.label`. The on-screen results are these attributes.

The frame loop draws at up to 60 fps while the p95 cost of the last
60 frames stays under 10 ms (60 % of 16.7 ms), caps itself to 30 fps above it,
and draws at full rate again below 6.7 ms (`rendering/frame-pacer.ts`; it
times its own frames, with tracing on or off). `?fps=30` forces the cap and
`?fps=60` removes it. Read `frame.interval.*` together with `frames.capped`.

Browsers round `performance.now()` to 0.1 ms or so; the stages that matter
take milliseconds. With tracing off, the frame loop calls the frame body
directly and the scene calls its own steps: no timing, no observers.

## Sampling and cost

- Server-started traces are mostly OpenSky polls. One poll is three spans,
  each about 0.5 KB. At one poll every 10 to 30 seconds per lane, that comes
  to tens of MB a day. Lower `OTEL_TRACES_SAMPLER_ARG` to keep less.
- At runtime, a span costs a few allocations and a channel send, and the
  export is one HTTP request every few seconds from a background thread.
  With tracing off, none of it runs.
- At build time, the OpenTelemetry crates and `prost` add a few minutes to a
  clean build. No second HTTP client is compiled: the exporter uses the
  crate's `reqwest`.

## Finding traces in Grafana

Explore → the Tempo data source (`grafanacloud-…-traces`) → TraceQL:

```text
{ resource.service.name = "sky-karen-server" && name = "GET /api/v1/live" }
{ name = "live.poll" && span.lane = "overview" }
{ name = "opensky.states" && status = error }
{ name = "GET /api/v1/aircraft/{icao24}/trace" } >> { name = "adsblol.trace" }
```

Visitors by IP (every page load polls `/live`). As a metrics query, one
series per address; the number of series is the number of distinct IPs in
the range:

```text
{ resource.service.name = "sky-karen-server" && span.http.route = "/api/v1/live" } | count_over_time() by (span.client.address)
```

Frame telemetry (switch the query type to a table, or use metrics queries):

```text
{ name = "frame.window" } | select(span.view, span.aircraft, span.frame.p95_ms, span.model.frame.p95_ms, span.convert.p95_ms, span.instances.p95_ms, span.render.p95_ms, span.blocking.ms)
{ name = "frame.window" && resource.browser.mobile = true }
{ name = "frame.window" && resource.app.label = "pixel-worker" && span.view = "globe" }
{ name = "frame.window" } | quantile_over_time(span.frame.p95_ms, .5) by (resource.service.version)
```

Benchmark runs (one `bench.phase` span per fleet × phase):

```text
{ name = "bench.phase" && span.app.label = "iphone" } | select(span.bench.run_id, span.bench.fleet, span.bench.phase, span.view, span.frame.p95_ms, span.model.frame.p95_ms, span.frames.dropped, resource.service.version)
{ name = "bench.phase" && span.bench.fleet = 10000 && span.bench.phase = "globe" } | quantile_over_time(span.frame.p95_ms, .5) by (resource.service.version)
```

## Tests

`server/tests/telemetry.rs` wires the traced adapters as `setup.rs` does and
exports to an in-memory exporter. It checks that a `/live` request with a
`traceparent` continues that trace, that the poll is its own trace with
`opensky.states` and `store.ingest` under `live.poll`, and that `store.read`
links to that poll.

`client/tests/telemetry.test.ts` does the same in the browser code with an
in-memory exporter: `traceparent` only on `/api/v1/*`, span names, the body
spans beside the request, and the fetch and the poll steps as children of
`live.poll`, the first poll under `page.load`, which ends at the first
`ready` or at the give-up time. `client/tests/frames.test.ts` covers the
histogram's error bound, each stage's own time, the measured adapters
forwarding unchanged, the `frame.window` spans and the `bench.phase` segments.
`client/tests/motion-worker.test.ts` checks the motion worker's protocol
in Node: the worker's frames equal a main-thread model drawn at the same
times, two buffers go back and forth, and the slot table stays in step.
