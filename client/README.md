# SkyKaren flight explorer

Run these commands inside this directory with Node 22.22 or later.

```sh
npm ci
npm run dev
```

The client uses Vite and TypeScript. All npm scripts, dependencies, tests, and build output stay here. The app needs no API key or Rust process.

## Views

| Hash route | What to try |
| --- | --- |
| #/blue-hour | Rotate the night globe. Click a plane to show its route. |
| #/altitude | Compare vertical stems on the tilted terrain map. FL350 means 35,000 feet in this simulation. |
| #/orbit | Rotate around Earth to see the route and height above the surface. |
| #/chase | Follow the aircraft. Drag to change the viewing angle. |
| #/fusion | Use the style button at the top right to compare Blue Hour, Orbit, and Altitude on one 3D globe. |

Use the arrow keys or drag to move the camera. Use the wheel or plus and minus keys to zoom. The crosshair resets the camera. Orbit, Fusion, and Chase require WebGL 2. Orbit and Fusion multiply height by 60 and Chase by 12 for visibility. Aircraft sizes are illustrative. The details panel shows simulated altitude in feet.

Press / to search by flight, airline, city, or airport code. Press Enter for the first match. Use the timeline to scrub a UTC day. The play button pauses or resumes playback. The speed button cycles through 1×, 10×, 60×, and 600×.

All flights are fictional. Each aircraft follows a repeating great-circle route with a simplified climb and descent. The simulation restarts at midnight UTC. It uses no live feeds. Altitude starts with local examples.

## Touch controls

Tap a view in the top row. Drag with one finger and pinch with two fingers to zoom. On small screens, tap the chevron beside the flight number to show details.

Fusion uses Blue Hour’s separate horizontal and vertical rotation. Swipe anywhere on the map, including outside the globe. Zoom in for finer control. Orbit keeps its surface tracking.

## Verification

- `npm test` checks route endpoints, time wrapping, and altitude.
- `npm run build` checks TypeScript and writes the production app to `dist/`.
- `npm run test:browser` builds the app and runs Playwright against a temporary local preview. This requires Google Chrome.

## Data and imagery

- [NASA Earth Observatory, Black Marble 2016](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) supplies the night image. The image uses Suomi NPP VIIRS data.
- [Three Globe example assets](https://github.com/vasturiano/three-globe/tree/master/example/img) supply [daytime imagery](https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg) and [terrain](https://unpkg.com/three-globe/example/img/earth-topology.png).
- [World Atlas](https://github.com/topojson/world-atlas) supplies simplified Natural Earth country boundaries.

## Orbit controls

Orbit keeps north at the top of the screen. The white aircraft travels along the cyan route. Thin lines connect the route to the ground. Gold aircraft represent other flights.

1. Drag the globe to move the ground under your pointer. Use the arrow keys for small adjustments.
2. Scroll over a location to zoom toward it. Over empty space, the wheel zooms around the center of the view.
3. Move **Tilt** from 0° to 70° to inspect the climb, cruise, and descent. The compass returns to an overhead view without changing the target.
4. Select another aircraft or search for a flight to animate to its route. Manual camera input stops the animation. Reduced motion skips it.
5. Select **Frame route** to fit both airports and the path in the available space. This restores the overhead view.

Near the poles or the edge of the globe, north stays up even if the ground point cannot follow the pointer exactly. Use Chase to follow a moving aircraft.

## Fusion

Fusion starts with Blue Hour lighting and Orbit controls. The style button changes the surface, aircraft colors, and route markings. The flight, playback, and camera continue unchanged. Select **Frame route** to inspect a flight. Use the crosshair to restore the globe overview.

Altitude adds shaded terrain, amber lines from aircraft to the surface, and flight levels. Tilt the camera to see height differences. The lines follow Earth's curvature and point outward from its center. The original Altitude page keeps its flat map and vertical lines.
