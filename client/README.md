# SkyKaren flight explorer

Run these commands inside this directory with Node 22.22 or later.

```sh
npm ci
npm run dev
```

The client uses Vite and TypeScript. All npm scripts, dependencies, tests, and build output stay here. The app needs no API key or Rust process.

## Globe and local map

The globe and local map share sculpted jets. Zoom in to reveal more aircraft. At close range MapLibre draws the surface and Three.js draws the jets above it. Tilt reveals scaled altitude and a dashed line to the selected jet’s ground position. Chase uses a separate camera and detailed model.

In dense traffic, the globe and the map draw only some aircraft (`src/rendering/aircraft/thinning.ts`), so that the map stays legible and the markers do not flicker while the camera moves. Each aircraft has a fixed random rank from its ICAO address. Each tile fixed to the globe shows its lowest ranks, about one aircraft per two screen cells of its area. A pan keeps almost the same aircraft, and a zoom adds or removes them in rank order. The spacing is random, so some icons overlap. The selected aircraft always shows.

The map loads [Terrarium elevation tiles](https://registry.opendata.aws/terrain-tiles/) at local zoom 7 and above. It shades slopes and raises buildings with reported heights from OpenFreeMap at zoom 13 and above. If elevation requests fail, the base map stays usable. Reload to retry. See [terrain credits](public/terrain.txt).

The map camera projects aircraft and paths above the terrain. We compress displayed height as the separation grows to keep high flights near their ground positions. Flight data stays unchanged. Aircraft and routes draw above the map so terrain and buildings cannot hide them. Chase keeps its own camera.

## Filters

**Filters**, below the search, limits which aircraft are drawn, picked and found by the search. Values in one dimension are OR, dimensions are AND. The bar shows the shown / total count and resets the filters. The link keeps them: `cat`, `op`, `type`, `reg`, `cs`, `from`, `to`, `alt` and `gs`, each a comma-separated list.

Filtering is client-side over loaded data (`src/features/flight-filter/filter.ts`) and makes no request. A selected aircraft that a filter hides stays in the poll's `sel`, so the polls do not change. Its chase or flight mode ends, and the camera then asks for its own area as after any camera move.

`src/domain/category.ts` derives one category per aircraft. It never guesses: without positive evidence the category is `unknown`.

| Data                           | In the live feed                      | Used for                                                                                                        |
| ------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Address                        | always                                | military address blocks; US registrations                                                                       |
| Callsign                       | most aircraft                         | operator, from an airline-style callsign (`DLH4AB`); cargo, government and passenger operators (`operators.ts`) |
| ICAO type, origin, destination | when the server's databases have them | type groups (`aircraft-types.ts`), airports                                                                     |
| Altitude, ground speed         | when reported                         | bands                                                                                                           |
| Registration, operator name    | only after the details were opened    | registration and operator filters                                                                               |
| ADS-B emitter category         | not sent to the client                | –                                                                                                               |

Of 2,329 aircraft in ADSB.lol snapshots of 12 areas (2026-12-26), 99% had a type, 67% an airline-style callsign, and 94% got a category other than `unknown`. OpenSky coverage can differ. Most unknown ones are types that fly both passengers and cargo for an airline that does both.

## Fusion

The app opens directly on the Fusion globe. Existing `#/fusion` links still work. The browser needs WebGL 2.

- Use the style button to select **Blue Hour**, **Orbit**, or **Altitude**. Each style changes the globe, aircraft trim, lighting, and route colors.
- Select an aircraft or press / to search for a flight, airline, city, or airport. The arrow keys move through the results; Enter opens the marked one, or the first.
- Drag or use the arrow keys to turn the globe. Pinch, scroll, or use the zoom buttons to change distance.
- Adjust **Tilt** to inspect the height of the route. The compass restores the overhead angle.
- Select **Frame route** to fit both airports on screen. The crosshair restores the globe overview.
- Select **Chase** beside **Frame route** to follow the aircraft. Drag to look around it. Style changes apply while following.
- Select **Exit chase** or press Escape to return. If you selected another flight, the globe frames its route.
- On phones, the details card is a bottom sheet above the timeline. It shows the flight number, route, flight level and speed; tap it or drag it up to expand the details, and drag it down to close them. The camera buttons sit on the sheet's top edge: the compass, **Tilt** (opens the slider), **Frame route** and **Chase**. Landscape phones show the card at the top of the left column.
- On phones, the zoomed-in map shows each label as a small two-line tag (callsign over altitude), and only where it covers no other tag or aircraft (`src/rendering/aircraft/labels.ts`). Zoom in to see more of them. The selected aircraft always has its tag.

The URL hash keeps the view, so a copied link opens the same aircraft and camera: `#sel=<icao24>&cam=<lon>,<lat>,<range>,<tilt>`, plus `chase=1`, and `flight=1` and `at=<Unix s>` in flight mode, and the filters (`src/features/share/link.ts`). The page rewrites the hash in place (`history.replaceState`) half a second after the view stops changing, so Back and Forward never get an entry per camera move. The link button on the details card copies the link. A linked live aircraft that is not in the feed yet is selected when it arrives, unless you pick another one first. The simulator does not keep its time in the link.

Use the timeline to scrub a UTC day. The speed button cycles through 1×, 10×, 60×, and 600×. All aircraft follow repeating simulated routes. The globe exaggerates altitude by 60×. Chase draws altitude at true scale (×1): the aircraft, its route and its history line are at their real height, and the basemap's ground is that far below the aircraft. The Chase basemap is flat and at mean sea level (no terrain), so at a high airport the aircraft stands above it by the airport's elevation. The details panel reports simulated feet. FL350 means 35,000 feet.

## Live data

The `source` URL parameter selects the flight source:

| Parameter           | Source                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none                | The build's `VITE_DEFAULT_SOURCE`, else the simulator. The release build sets `live`.                                                                     |
| `?source=sim`       | The simulator, whatever the build's default.                                                                                                              |
| `?source=live`      | The server's `/api/v1` on the same origin. In dev, Vite proxies `/api` to `http://127.0.0.1:8080`.                                                        |
| `?source=mock-live` | The contract fixtures in `../contracts/fixtures/v1`, replayed in a loop with advancing time. No server. `&mockPoll=10` sets its poll interval in seconds. |
| `?source=stub-live` | Three fixed, fictional aircraft (dev only).                                                                                                               |

With `?trace=1` and a server that has tracing on, a live source sends its polls and its first load (navigation to the first up-to-date aircraft drawn) to Grafana Tempo as traces, through the server. It also times every drawn frame, stage by stage (motion model, the two passes over the aircraft, overlay, map, render), and sends a `frame.window` summary every 10 s; add `&label=<name>` to tell runs apart, for example per device. Without it, no tracing code loads. See [docs/opentelemetry.md](../docs/opentelemetry.md#frame-telemetry).

Live mode has no day slider, speed button, pause, or restart. A **LIVE · ~35s** badge shows how far the view runs behind real time. This delay is the poll interval plus a margin (30 s + 5 s by default). The server can change the poll interval (`next_poll_s`). A second badge shows when the feed is connecting, degraded, stale, or offline. **Degraded** means a failure: the last upstream request failed or was rate limited. When the server only polls less often to stay within the daily credit budget (the `reduced` and `low` governor tiers), the badge says **Conserving credits** in the neutral colour instead. The footer credits OpenSky Network whenever live data is shown. Until up-to-date aircraft are drawn (while connecting, while the server wakes up and fetches, or while only a stale snapshot is there), a loading overlay over the globe says what is happening and for how long. It closes by itself and never takes input; the globe stays usable behind it.

The live source polls `GET /api/v1/live` after each `next_poll_s`. It sends the last `epoch` as `since`, the last `ETag` as `If-None-Match`, and a random `X-Viewer-Id` that stays the same until the page reloads. It merges full snapshots and deltas. The server polls OpenSky only while viewers request data, and it counts each `X-Viewer-Id` as one viewer. Failed requests back off from 2 s to 60 s, or wait the server's `retry_after_s`. A request without an answer is aborted after 15 s and counts as failed. So does a response the page cannot apply; the poll after it asks for a full snapshot. While the data is behind (status `stale`, or the newest position older than one poll interval), the next request comes after 2 s, then 4, 8 … up to `next_poll_s`; a `Retry-After` header is never undercut. When zoomed in, the request carries the visible area plus a margin of 20 % per side (at least 0.1°) as `bbox`; a view that fits OpenSky's 1-credit area (25 sq deg) keeps a box that fits it. The box stays the same while the view stays inside it, and changes when the view leaves it or the padded view falls below half its area. The globe overview and views across the antimeridian request the whole world. The selected aircraft goes as `sel`. A new box or selection asks for a full snapshot at once, 0.4 s after the camera stops, instead of at the next poll. That request never comes later than the scheduled poll, and never before a backoff or `Retry-After` ends. A `/live` request reads the server's store and spends no OpenSky credits itself; the server polls OpenSky on its own schedule. While the tab is hidden, no `/live` request starts, so a hidden page counts as no viewer; a request already under way may finish. A page that loads hidden asks nothing until it is first shown. When the tab is shown again, one request goes out at once (or when a backoff or `Retry-After` ends), and after more than two poll intervals it asks for a full snapshot while the aircraft and the selection stay where they were.

Each row becomes a motion sample at its position time `t`. The motion model then draws the aircraft (see below). Stale rows are held in place and fade out. If the selected aircraft leaves the feed, the selection and Chase clear.

The details card of a live aircraft shows its callsign, ICAO 24-bit address, altitude in feet and as a flight level, ground speed, vertical rate and position source. It also shows whether the drawn position is tracked, predicted (dead reckoning) or stale. A missing value shows as "—". On the map and the globe, the label of an aircraft whose last report has no altitude leaves the altitude out (`src/rendering/aircraft/labels.ts`). On selection, the app requests `GET /api/v1/aircraft/{icao24}` once per aircraft per session for registration, type, operator, route and the data sources. A 404 shows "Unknown aircraft". In `mock-live`, only the two aircraft in the contract fixtures have details.

With live data from a source that has flight history (`?source=live` and `?source=mock-live`), the details card has a **View flight history** button. It switches to flight mode, which shows only the tracked aircraft: the others disappear from the globe and the map, cannot be selected, and keep updating in the background. Selecting another flight from search, **Back to live**, the close button or Escape leaves flight mode and shows them all again. Flight mode requests `GET /api/v1/aircraft/{icao24}/trace`, the positions that ADSB.lol stored for the aircraft over about the last 24 hours. A panel below the card shows the number of legs and positions and the time span in UTC, or "No history for this aircraft" (404), or that the history is unavailable or its daily budget is spent, with the server's retry time (503). When the server cannot refresh the trace and serves an old cached copy (`stale_reason` set), the panel says how old and why, for example "History as of 2026-12-16 15:50 UTC – ADSB.lol unavailable" or "… – today's history budget is spent"; a fresh answer shows no warning. While a trace is shown, the panel and the footer credit every name in its `attribution`, ADSB.lol with a link to its ODbL license. When the trace arrives, the globe draws each leg as its own line along the great circle between reports, raised by the same altitude exaggeration as the aircraft, and the camera moves to fit all legs. The line colour shows altitude: green near the ground, then yellow (10,000 ft), rose (25,000 ft) and fuchsia (40,000 ft and above). Positions on the ground or without an altitude lie on the surface in grey. The zoomed-in map draws the same colours over a dark casing. **Back to live**, the close button or Escape leaves flight mode and removes the path. On phones, the **X** beside the flight's name or **Exit** in the header does this. In `mock-live`, only the aircraft in `trace.json` has a trace.

In flight mode with a trace, the timeline scrubs the tracked aircraft along its trace. The bar runs from the first trace position to the live end. Drag it to place the aircraft at that time; the bar shows the time (UTC), the flight level, the altitude and the ground speed there. Between two reports, the aircraft follows the motion model's curve with a linear altitude, so it stays on the drawn line. Between two legs, it waits at the last position of the earlier leg ("Between flights"). Play moves along the trace at the speed button's 1×, 10×, 60× or 600×; pause at the live end holds that time. Dragging into the last 1% of the bar, reaching the end while playing, or **Go live** returns to the live end, where the aircraft is drawn at its live position as in live mode. While the aircraft is in the live data, a dashed white line joins the last trace position to its live position, and scrubbing after the last trace position moves along that line. If the aircraft is not in the live data (landed or out of coverage), a **Not live** badge shows and the bar ends at the last trace position. While flight mode stays open, the app requests the trace again every 5 minutes (the server caches it for 5 minutes). A refresh keeps the scrub position, the camera and, if it fails, the shown trace.

When you select a live aircraft whose route is known, the map draws its route line. The app requests the aircraft's trace once for that selection (one ADSB.lol history request on the server, which caches it for 5 minutes) and draws the last leg, if it is still in progress, as the flown path from the departure airport, coloured by altitude like flight mode. A dim line joins the end of that path to the aircraft, and a dashed great circle runs from the aircraft to the destination. Both airports show their IATA code (ICAO when there is none). If the trace is missing, unavailable, out of budget or its last leg has ended, a dim great circle from the origin to the aircraft takes the place of the flown path; the card shows no extra error. An aircraft without a known route gets no route line and no trace request. The lines follow the aircraft every frame and go when the selection clears or the card closes. A new selection of the same aircraft within 5 minutes, and **View flight history**, reuse that answer instead of requesting the trace again; in flight mode only the dashed line ahead and the airports are added to the trace. Live mode never requests the trace on a timer. In `mock-live`, `&mockTrace=down` answers every trace request with 503.

The selected live aircraft also draws a comet tail: a line along where it was drawn over the last 60 s, fading toward its oldest point (`src/features/comet-tail/`). It is built only from the positions the scene draws each frame (in chase, the smoothed pose), so it ends at the aircraft, never runs ahead of it, and costs no request: no extra `/live`, `/trace` or `/aircraft` call, no wider box, and no change to `sel` or the poll interval. It starts empty at each selection and grows to 60 s; deselecting, selecting another aircraft or the aircraft leaving the feed clears it. It breaks instead of drawing a line across a gap: a pause of more than 2 s between frames (a hidden tab, sleep and resume), a step faster than 700 m/s (the drawn position jumped when reports resumed), or a stale aircraft. Simulated and scrubbed (flight mode) aircraft have none.

Search finds only aircraft that pass the filters. In live mode it matches callsign, ICAO 24-bit address, the departure and arrival ICAO codes from the feed, and the registrations of aircraft whose details have loaded. The list shows at most 100 results, exact matches first.

In Chase, the app draws the live aircraft at a smoothed pose and puts the camera behind it. Every live aircraft is evaluated at the exact frame time, so nothing moves in whole-second steps. Position and altitude each follow the motion model through a critically damped filter, with the curve velocity and the reported vertical rate fed forward. Steady flight has no lag. Corrections from new reports and cross-fades do not jerk the camera. The camera heading lags the aircraft heading. Three `MotionConfig` fields set the time constants: `chasePosS` (default 1 s, URL `chasePos`), `chaseAltS` (3 s, `chaseAlt`) and `chaseHeadingS` (2 s, `chaseHeading`). If the chased aircraft dead-reckons, a note reads **No new report · estimated position**. When its data runs out, the note reads **Signal lost · holding last position**, and the aircraft coasts to a stop. If it leaves the feed, the camera moves back to the globe over its last position. In flight mode, an aircraft drawn at a scrubbed time of its history is not smoothed: it is drawn exactly on its history line while you drag the slider and at every playback speed.

The live app accepts the same `MotionConfig` URL parameters as the smoothing lab, for example `?source=live&delay=65&margin=5&drMax=60&decay=1.5`. If `nextPollS` or `delay` is set, the draw delay stays fixed. If a value is invalid, the app logs a warning and uses the defaults.

`src/api/schema.d.ts` holds TypeScript types generated from `../contracts/api-v1.openapi.yaml` with `openapi-typescript`. After a contract change, run `npm run gen:api` and commit the result. `npm test` fails while the file is stale.

## Motion model and smoothing lab

`src/motion/` turns live position samples into smooth motion. It is pure TypeScript with no three.js and no DOM. Each aircraft is drawn at `serverNow - D`. By default, D is the next poll interval plus a 5 s margin. Between samples, the model uses cubic Hermite curves with ground speed and track as tangents. After the last sample, it dead-reckons for up to 60 s, then holds the aircraft and fades it out. A new aircraft is extrapolated back from its first sample by up to 60 s, or by D when D is longer (the slower budget tiers), so it shows as soon as it arrives. `MotionConfig` in `src/motion/config.ts` holds every parameter and documents its default. Each frame, `MotionModel.draw` writes every aircraft into one reused `MotionFrame` (a typed array per field, a slot per aircraft), so the frame loop creates no object per aircraft in the model; latitude and longitude are computed only when a consumer reads them. A `SegmentCache` keeps the constants of each aircraft's current segment (tangent plane, Hermite coefficients) in typed arrays, and rebuilds them only when the segment changes.

### Motion worker

By default the live app runs the motion model in a Web Worker (`src/motion/worker/`), so the main thread only renders. `?motion=main` runs it on the main thread instead, and `?motion=worker` forces the worker. If the browser has no `Worker`, or the worker fails (an error, or no frame for 2 s and 10 rendered frames), the app logs a warning and moves the model to the main thread; the aircraft then start again from their last sample and fade in.

- The main thread keeps the poller and the store. It sends each poll's ingests and removals to the worker as one batch.
- Each rendered frame uses the newest frame the worker has finished, then asks the worker to draw the next one, one frame interval ahead (the mean gap between recent frames). The drawn positions are therefore up to about one frame old; telemetry reports this as `model.age`.
- A `MotionFrame` keeps every field in one `ArrayBuffer`. Two buffers go back and forth: the main thread reads one while the worker fills the other. Both directions transfer the buffer, so nothing is copied.
- Each frame carries the changes to the slot table (which aircraft owns which slot) since the last frame, with a version number. A frame that skips a version fails the worker. Picking, cards, chase, the trace join and search read the same `MotionFrame` as before.
- The message protocol and its bookkeeping are pure (`protocol.ts`, `host.ts`, `client.ts`). `tests/motion-worker.test.ts` connects both sides in Node, without a real worker.

Run `npm run lab` to open the smoothing lab at `/lab/`. The lab is a development page; `npm run build` does not include it. It samples synthetic flights, runs the motion model, and draws the true path, the drawn path, and the error statistics. URL parameters change the run, for example `/lab/?sample=65&delay=70&drMax=60&decay=1.5`.

- Simulation: `sample` (poll interval, s; also sets `nextPollS`), `jitter` (poll timing, ± s), `age` (maximum position age, s), `noise` (m), `dropout` (lost poll probability), `latency` (s), `skew` (client clock offset, s), `speed` (simulation speed), `seed`, `scale` (m per pixel).
- Model: `delay`, `margin`, `drMax`, `decay`, `altDecay`, `crossfade`, `fadeIn`, `chasePos`, `chaseAlt`, `chaseHeading`, or any `MotionConfig` field name, such as `staleRemoveS=90`. Use `delay=null` for the default delay.
- Chase view: `chase` selects the flight (panel index from 0; default 3, the climb). The **Chase view** panel plots the speed per frame and the altitude of that flight for the last 120 s: the motion model output and the chase smoothing. It reports the largest speed change between frames and the count of vertical reversals.

## Verification

- `npm test` checks route endpoints, time wrapping, altitude, playback modes, the motion model, trace scrubbing, the chase smoothing, the API client, delta merging, flight mode and the trace client, and that the generated API types are current. `tests/chase.test.ts` replays mock-live tracks at 60 fps: in steady flight the drawn speed changes by at most 2 m/s between frames, and a steady climb never moves down.
- `tests/motion-golden.test.ts` replays a fixed synthetic fleet (`tests/fixtures/motion-golden.json`: every ingest and the expected draw states) through the motion model and checks positions within 1 m, and altitude, heading, speed, opacity and phase. It must pass unchanged when only performance changes. If motion is meant to change, regenerate the fixture with `UPDATE_GOLDEN=1 npx vitest run tests/motion-golden.test.ts` and say why in the pull request.
- `npm run build` checks TypeScript and writes the production app to `dist/`.
- `npm run test:browser` builds the app and runs Playwright against a temporary local preview, including `?source=mock-live`. This requires Google Chrome. To use another Chromium build, such as Playwright's, set `E2E_BROWSER_PATH` to its executable. The checks never reach the network: the basemap style is served locally, and any other request to another origin fails the run. They wait on page state, not fixed times, so a slow machine passes too. In `mock-live` they add `&mockStep=0`, which holds the mock's script (which aircraft are present, and the feed status) at that step. Positions still advance. The check moves the script with `window.skyKarenMock.setStep(n)`.
- `npm run test:e2e` (or `just e2e` from the repository root) runs the whole live chain, FLIGHT mode included, without OpenSky credits or ADSB.lol quota. See below.

## Benchmark

`?bench=1` runs a repeatable load on the real live path (`LiveSource`, the motion model and the scene) on any device, also in the release build. Without the flag, nothing of it loads. The code is in `src/bench/`.

- **Feed.** A seeded synthetic `/api/v1/live` inside the page (`src/bench/feed.ts`): no network for aircraft data. The same seed gives the same fleet on every device. Each aircraft reports like a real feed (most every snapshot, some every second or third), so the motion model keeps interpolating and switching segments. The feed ignores `bbox`, so every phase draws the whole fleet. Aircraft details and traces are 404s.
- **Script.** For each fleet size: a warm-up, then four phases with a fixed camera: `globe` (overview), `region` (over Frankfurt), `map` (MapLibre close-up) and `chase` (one aircraft). Each phase waits 2 s after the camera move, then is measured. The map phase waits up to 8 s more for its tiles, which come from the network. If they do not load, the run goes on and the phase records `view` and `map.status`.
- **Measurements.** The frame telemetry (see [docs/opentelemetry.md](../docs/opentelemetry.md#frame-telemetry)) measures each fleet × phase as one window: p50, p95 and p99 of every stage, the frame interval, dropped frames, and the heap on Chrome (Safari reports timings only). Benchmark mode turns tracing on and sends one `bench.phase` span per fleet × phase.
- **Results.** At the end, a table shows on screen. **Copy JSON** copies every number with the build commit, browser, device pixel ratio, viewport, frame rate mode (`frameRate`), motion mode (`motion`), label, time, seed and fleet sizes. Where the clipboard is not available (for example iPhone Safari over plain http), it shows the JSON selected; copy it from there.

URL options, all optional: `fleet=1000,5000,10000` (fleet sizes, in order), `label=<text>`, `seed=1`, `warmup=20` (s per fleet), `phase=10` (s measured per phase), `settle=2` (s after each camera move), `mapWait=8` (s, most extra wait for map tiles), `poll=10` (s between snapshots; the real feed uses 30), `fps=30|60` (force the frame rate), `motion=main|worker` (where the motion model runs; see "Motion worker"). One run with the defaults takes about 4 minutes. By default the app draws at up to 60 fps (every second animation frame on a 120 Hz display) and caps itself to 30 fps when the p95 frame cost exceeds 10 ms; `?fps=30` forces the cap, `?fps=60` removes it. Each phase records `frames.capped`, the frames drawn while capped, so compare `frame.interval` only between runs with the same `frameRate`. `npm run bench` takes `--fps` and `--motion`. Keep the page visible: a hidden page draws no frames, and the results say so.

- **Laptop:** `npm run bench` builds the current tree, serves it locally, runs Chrome 5 times and prints the median table. Options: `--runs N`, `--fleet 1000,5000`, `--out results.json`, `--label text`, `--headed`, and `--warmup`, `--phase`, `--settle`, `--mapWait`, `--poll`, `--seed` as above. For Safari, open the page by hand (see below).
- **Deployed version:** `npm run bench -- --url https://<host>/ --out deployed.json`, or open `https://<host>/?bench=1&label=macbook-safari` in any browser.
- **iPhone:** open `https://<host>/?bench=1&label=iphone`, or a local build: `npm run build && npx vite preview --host`, then `http://<laptop-ip>:4173/?bench=1&label=iphone`. Keep the screen on. At the end, tap **Copy JSON** and save the text as a file.
- **Two options, one build:** `npm run bench -- --vary motion=main,worker` runs the same build with each value, interleaved, and prints the A/B table of the first value against the second. Any run option works, for example `--vary fps=30,60`.
- **A/B:** `npm run bench:ab -- <baseRef> [--runs N]` builds `<baseRef>` in a temporary git worktree and the current tree, serves both, runs them interleaved (A, B, A, B, …, 5 runs each by default) and prints a markdown table: per fleet and stage, the medians of p50 and p95, base against candidate, and the change in %. It removes the worktree at the end. The base must have the benchmark mode.
- **Compare saved results:** `npm run bench:compare -- a.json b.json` prints the same table from two files of `--out`, or from two results copied with **Copy JSON** (for example two devices, or two deployed versions).

The table's stage values are, per run, the mean over the phases where the stage ran, then the median over runs. Numbers are only comparable on the same machine, browser, viewport and options.

## End-to-end run

`npm run test:e2e` builds the client and then runs `tests/e2e/live-e2e.mjs`. The script does these steps:

1. It starts `tests/e2e/opensky-stub.mjs`, a local OpenSky stand-in. The stub answers the OAuth token request and `/api/states/all` with four fictional aircraft. One aircraft circles, two fly straight, and one is parked. Their positions follow the wall clock. The stub records every request. It also starts `tests/e2e/adsblol-stub.mjs`, a local ADSB.lol stand-in. That stub answers the free route lookup (`POST /api/0/routeset`, no routes) and `GET /1/trace/full/{hex}` for AAL100 (`a4d849`) only. The trace is built at request time: an earlier finished leg, then a current leg along the OpenSky stub's path for the same aircraft, ending about 20 s ago, so the server reports it as ongoing. Other aircraft get a 404.
2. It builds the server with `cargo build` and starts it on a free port. The server gets dummy credentials, the stub URLs (`OPENSKY_API_BASE_URL` and `OPENSKY_TOKEN_URL` for the OpenSky stub, `ADSB_LOL_API_BASE_URL` for the ADSB.lol stub), 5 s poll intervals, a 6 s idle timeout, and the enrichment fixtures in `server/tests/fixtures/enrichment`.
3. It starts a Vite preview that proxies `/api` to that server, and it opens `?source=live&delay=8&probe` in Chrome. The page comes from the shared test harness: fixed viewport, stubbed map style, and every request to another origin blocked.
4. It runs these checks:
   - The server does not poll before the page opens.
   - The badge shows the 8 s delay from the URL.
   - Aircraft appear.
   - Three aircraft move on every frame at their true speed, with no jump. The circling aircraft turns.
   - The feed is not offline.
   - Searching for and selecting AAL100 fills the card from `/api/v1/aircraft` (registration N401AN, JFK → LHR).
   - View flight history: the trace has 2 legs and the last one is ongoing, the globe draws both legs, and ADSB.lol is credited in the panel and in the bar.
   - Scrubbing the paused bar into the current leg changes the shown time and position. The position is on the stub's path.
   - Back to live removes the path and the bar, and the LIVE badge returns.
   - Picking FRA just after a poll asks for a box around it in less than 3.5 s, before the next scheduled poll, and the aircraft circling there is drawn.
   - `/api/v1/status` shows a recent successful fetch.
   - The stub sees no polls after the page closes and the idle timeout ends.
   - A new page after that idle time gets current data in its first `/live` response (status `ok`, no older than one poll interval), draws the aircraft, and the loading overlay closes, all with no input.
   - Neither stub gets an unexpected request, and the ADSB.lol stub gets exactly one trace request, for `a4d849`. The page sends no request to another origin.
5. It stops every process, also after a failure.

The run takes about 45 s after the first build, and it needs Google Chrome and the Rust toolchain. Run it in the Nix dev shell (`nix develop -c just e2e`). CI does not run it.

The `?probe` URL parameter adds a read-only `skyKarenProbe` object to the page. The check reads the drawn position of each aircraft from it. To run the stubs alone, use `node tests/e2e/opensky-stub.mjs 8090` and `node tests/e2e/adsblol-stub.mjs 8091`, and point the server at `http://127.0.0.1:8090/api/`, `http://127.0.0.1:8090/token` and `http://127.0.0.1:8091/`.

## Data and imagery

- [NASA Earth Observatory, Black Marble 2016](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) supplies the night image. The image uses Suomi NPP VIIRS data.
- [Three Globe example assets](https://github.com/vasturiano/three-globe/tree/master/example/img) supply [terrain](https://unpkg.com/three-globe/example/img/earth-topology.png).
- [World Atlas](https://github.com/topojson/world-atlas) supplies simplified Natural Earth country boundaries.
- [OpenSky Network](https://opensky-network.org/) supplies the live aircraft positions (`?source=live`).
- [ADSB.lol](https://adsb.lol/) supplies flight history in flight mode, under the [Open Database License (ODbL 1.0)](https://opendatacommons.org/licenses/odbl/1-0/).
