# SkyKaren flight explorer

Run these commands inside this directory with Node 22.22 or later.

```sh
npm ci
npm run dev
```

The client uses Vite and TypeScript. All npm scripts, dependencies, tests, and build output stay here. The app needs no API key or Rust process.

## Fusion

The app opens directly on the Fusion globe. Existing `#/fusion` links still work. The browser needs WebGL 2.

- Use the style button to select **Blue Hour**, **Orbit**, or **Altitude**. Each style changes the globe, aircraft trim, lighting, and route colors.
- Select an aircraft or press / to search for a flight, airline, city, or airport. Press Enter for the first match.
- Drag or use the arrow keys to turn the globe. Pinch, scroll, or use the zoom buttons to change distance.
- Adjust **Tilt** to inspect the height of the route. The compass restores the overhead angle.
- Select **Frame route** to fit both airports on screen. The crosshair restores the globe overview.
- Select **Chase** beside **Frame route** to follow the aircraft. Drag to look around it. Style changes apply while following.
- Select **Exit chase** or press Escape to return. If you selected another flight, the globe frames its route.
- On phones, tap the chevron next to the flight number to expand details.

Use the timeline to scrub a UTC day. The speed button cycles through 1×, 10×, 60×, and 600×. All aircraft follow repeating simulated routes. The globe exaggerates altitude by 60× and Chase by 12×. The details panel reports simulated feet. FL350 means 35,000 feet.

## Live data

The `source` URL parameter selects the flight source:

| Parameter           | Source                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none                | The simulator (default).                                                                                                                                  |
| `?source=live`      | The server's `/api/v1` on the same origin. In dev, Vite proxies `/api` to `http://127.0.0.1:8080`.                                                        |
| `?source=mock-live` | The contract fixtures in `../contracts/fixtures/v1`, replayed in a loop with advancing time. No server. `&mockPoll=10` sets its poll interval in seconds. |
| `?source=stub-live` | Three fixed, fictional aircraft (dev only).                                                                                                               |

Live mode has no day slider, speed button, pause, or restart. A **LIVE · ~35s** badge shows how far the view runs behind real time. This delay is the poll interval plus a margin (30 s + 5 s by default). The server can change the poll interval (`next_poll_s`). A second badge shows when the feed is connecting, degraded, stale, or offline. The footer credits OpenSky Network whenever live data is shown.

The live source polls `GET /api/v1/live` after each `next_poll_s`. It sends the last `epoch` as `since` and the last `ETag` as `If-None-Match`, and merges full snapshots and deltas. Failed requests back off from 2 s to 60 s, or wait the server's `retry_after_s`. When zoomed in, the request carries the visible area as `bbox`. The globe overview and views across the antimeridian request the whole world. The selected aircraft goes as `sel`. A new area or selection asks for a full snapshot.

Each row becomes a motion sample at its position time `t`. The motion model then draws the aircraft (see below). Stale rows are held in place and fade out. If the selected aircraft leaves the feed, the selection and Chase clear.

The details card of a live aircraft shows its callsign, ICAO 24-bit address, altitude in feet and as a flight level, ground speed, vertical rate and position source. It also shows whether the drawn position is tracked, predicted (dead reckoning) or stale. A missing value shows as "—". On selection, the app requests `GET /api/v1/aircraft/{icao24}` once per aircraft per session for registration, type, operator, route and the data sources. A 404 shows "Unknown aircraft". In `mock-live`, only the two aircraft in the contract fixtures have details.

Search in live mode matches callsign, ICAO 24-bit address, the departure and arrival ICAO codes from the feed, and the registrations of aircraft whose details have loaded. The list shows at most 100 results, exact matches first.

In Chase, the app draws the live aircraft at a smoothed pose and puts the camera behind it. The selected aircraft is evaluated every frame; other aircraft share one motion frame per second. Position and altitude each follow the motion model through a critically damped filter, with the curve velocity and the reported vertical rate fed forward. Steady flight has no lag. Corrections from new reports and cross-fades do not jerk the camera. The camera heading lags the aircraft heading. Three `MotionConfig` fields set the time constants: `chasePosS` (default 1 s, URL `chasePos`), `chaseAltS` (3 s, `chaseAlt`) and `chaseHeadingS` (2 s, `chaseHeading`). If the chased aircraft dead-reckons, a note reads **No new report · estimated position**. When its data runs out, the note reads **Signal lost · holding last position**, and the aircraft coasts to a stop. If it leaves the feed, the camera moves back to the globe over its last position.

The live app accepts the same `MotionConfig` URL parameters as the smoothing lab, for example `?source=live&delay=65&margin=5&drMax=60&decay=1.5`. If `nextPollS` or `delay` is set, the draw delay stays fixed. If a value is invalid, the app logs a warning and uses the defaults.

`src/api/schema.d.ts` holds TypeScript types generated from `../contracts/api-v1.openapi.yaml` with `openapi-typescript`. After a contract change, run `npm run gen:api` and commit the result. `npm test` fails while the file is stale.

## Motion model and smoothing lab

`src/motion/` turns live position samples into smooth motion. It is pure TypeScript with no three.js and no DOM. Each aircraft is drawn at `serverNow - D`. By default, D is the next poll interval plus a 5 s margin. Between samples, the model uses cubic Hermite curves with ground speed and track as tangents. After the last sample, it dead-reckons for up to 60 s, then holds the aircraft and fades it out. `MotionConfig` in `src/motion/config.ts` holds every parameter and documents its default.

Run `npm run lab` to open the smoothing lab at `/lab/`. The lab is a development page; `npm run build` does not include it. It samples synthetic flights, runs the motion model, and draws the true path, the drawn path, and the error statistics. URL parameters change the run, for example `/lab/?sample=65&delay=70&drMax=60&decay=1.5`.

- Simulation: `sample` (poll interval, s; also sets `nextPollS`), `jitter` (poll timing, ± s), `age` (maximum position age, s), `noise` (m), `dropout` (lost poll probability), `latency` (s), `skew` (client clock offset, s), `speed` (simulation speed), `seed`, `scale` (m per pixel).
- Model: `delay`, `margin`, `drMax`, `decay`, `altDecay`, `crossfade`, `fadeIn`, `chasePos`, `chaseAlt`, `chaseHeading`, or any `MotionConfig` field name, such as `staleRemoveS=90`. Use `delay=null` for the default delay.
- Chase view: `chase` selects the flight (panel index from 0; default 3, the climb). The **Chase view** panel plots the speed per frame and the altitude of that flight for the last 120 s: the motion model output and the chase smoothing. It reports the largest speed change between frames and the count of vertical reversals.

## Verification

- `npm test` checks route endpoints, time wrapping, altitude, playback modes, the motion model, the chase smoothing, the API client, delta merging, and that the generated API types are current. `tests/chase.test.ts` replays mock-live tracks at 60 fps: in steady flight the drawn speed changes by at most 2 m/s between frames, and a steady climb never moves down.
- `npm run build` checks TypeScript and writes the production app to `dist/`.
- `npm run test:browser` builds the app and runs Playwright against a temporary local preview, including `?source=mock-live`. This requires Google Chrome.

## Data and imagery

- [NASA Earth Observatory, Black Marble 2016](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) supplies the night image. The image uses Suomi NPP VIIRS data.
- [Three Globe example assets](https://github.com/vasturiano/three-globe/tree/master/example/img) supply [terrain](https://unpkg.com/three-globe/example/img/earth-topology.png).
- [World Atlas](https://github.com/topojson/world-atlas) supplies simplified Natural Earth country boundaries.
- [OpenSky Network](https://opensky-network.org/) supplies the live aircraft positions (`?source=live`).
