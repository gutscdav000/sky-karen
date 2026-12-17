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

## Motion model and smoothing lab

`src/motion/` turns live position samples into smooth motion. It is pure TypeScript with no three.js and no DOM. Each aircraft is drawn at `serverNow - D`. By default, D is the next poll interval plus a 5 s margin. Between samples, the model uses cubic Hermite curves with ground speed and track as tangents. After the last sample, it dead-reckons for up to 60 s, then holds the aircraft and fades it out. `MotionConfig` in `src/motion/config.ts` holds every parameter and documents its default.

Run `npm run lab` to open the smoothing lab at `/lab/`. The lab is a development page; `npm run build` does not include it. It samples synthetic flights, runs the motion model, and draws the true path, the drawn path, and the error statistics. URL parameters change the run, for example `/lab/?sample=65&delay=70&drMax=60&decay=1.5`.

- Simulation: `sample` (poll interval, s; also sets `nextPollS`), `jitter` (poll timing, ± s), `age` (maximum position age, s), `noise` (m), `dropout` (lost poll probability), `latency` (s), `skew` (client clock offset, s), `speed` (simulation speed), `seed`, `scale` (m per pixel).
- Model: `delay`, `margin`, `drMax`, `decay`, `altDecay`, `crossfade`, `fadeIn`, or any `MotionConfig` field name, such as `staleRemoveS=90`. Use `delay=null` for the default delay.

## Live mode (dev stub)

Open the app with `?source=stub-live` to test the live-mode UI without a server. This dev-only source serves three fixed, fictional aircraft. Live mode has no day slider, speed button, pause, or restart. A **LIVE · ~35s** badge shows how far the view runs behind real time. The delay is the poll interval plus a margin (30 s + 5 s by default).

## Verification

- `npm test` checks route endpoints, time wrapping, altitude, playback modes, and the motion model.
- `npm run build` checks TypeScript and writes the production app to `dist/`.
- `npm run test:browser` builds the app and runs Playwright against a temporary local preview. This requires Google Chrome.

## Data and imagery

- [NASA Earth Observatory, Black Marble 2016](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) supplies the night image. The image uses Suomi NPP VIIRS data.
- [Three Globe example assets](https://github.com/vasturiano/three-globe/tree/master/example/img) supply [terrain](https://unpkg.com/three-globe/example/img/earth-topology.png).
- [World Atlas](https://github.com/topojson/world-atlas) supplies simplified Natural Earth country boundaries.
