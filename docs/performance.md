# How the client got fast

This page records the performance work on the browser client (the PERF epic,
December 2026): what each step changed, why it helped, how it works, and what
it measured. The steps build on each other, in this order.

All numbers before P-3 come from one machine: an Apple M4 Pro (14 cores,
48 GB), headless Chrome 159, a 1280×720 viewport at 1×, `npm run bench` with
seed 1, 5 interleaved runs per side. They are medians of the p50 (or p95)
frame cost in milliseconds, at 10 000 aircraft unless the text says otherwise.
Compare numbers only within one table: the machine, the browser and the
options must match.

| Step | PR | What changed | 10k frame p50 (ms) |
| --- | --- | --- | --- |
| P-1b | #65–#68 | Frame telemetry, benchmark mode, golden motion test | 9.44 (baseline) |
| P-2.1 | #69 (#75) | One Earth radius; motion → globe by an axis swap | no change beyond noise (`convert` −21 %) |
| P-2.2 | #70 (#76) | No allocation per aircraft per frame | 9.31 → 6.56 |
| P-2.3 | #71 (#77) | Curve constants cached per segment | 6.56 → 5.74 |
| P-2.4 | #72 (#78) | Instance matrices straight from the motion buffers | 5.81 → 5.29 |
| P-2.6 | #73 | Draw at the display rate; 30 fps only when frames are costly | 5.27 → 4.21, and 30 → 60 fps |
| P-2.5 | #74 | Motion model in a Web Worker | 4.24 → 2.00 on the main thread |
| P-3 | this PR | Motion kernel in Rust/WebAssembly (`?motion=wasm`), an experiment | main thread unchanged; worker draw −35 % to −49 % (dev box, see [P-3](#p-3-the-motion-kernel-in-rustwebassembly)) |

In total, the main thread's frame at 10k aircraft went from 9.44 ms to
2.00 ms (−79 %), while the frame rate doubled from 30 to 60 fps.

PRs #69–#72 were stacked and first merged into each other's branches; their
code reached `main` as #75–#78, the same commits.

## What a frame does

Every drawn frame of the live globe runs these stages (see
[opentelemetry.md](opentelemetry.md#frame-telemetry)):

1. `model.frame`: the motion model computes each aircraft's position at
   "server time minus the draw delay": a curve between its last reports,
   or dead reckoning after the last one, with fades and cross-fades.
2. `convert`: each position becomes a point on the 3D globe.
3. `instances`: cull aircraft outside the view, keep one per screen cell,
   write one 4×4 matrix per aircraft into the GPU instance buffer.
4. `overlay`, `map` (the MapLibre close-up), `render` (three.js draws).

At the start, `model.frame` was 7.0 of the 9.4 ms (74 %).

## P-1b: measure first (#65–#68)

**Problem.** Numbers from the live site depended on whatever the feed held
at that moment, so two commits, versions or devices could not be compared.

**Change.**

- **Frame telemetry (#65–#67).** With `?trace=1`, each stage of each frame
  feeds a fixed log-linear histogram (no allocation per frame, percentiles
  within 6.25 %). A `frame.window` span reports p50/p95/p99 per stage every
  10 s. The timing lives in adapters around ports (`SceneSteps`,
  `LivePorts`), not inline in the logic.
- **Benchmark mode (#68).** `?bench=1`, in the production bundle, runs a
  fixed script on the real live path. A seeded synthetic `/api/v1/live`
  inside the page feeds the real `ApiClient`, poller, store, motion model
  and scene, so the same seed gives the same fleet on any device. For each
  fleet size (1k, 5k, 10k) it measures four views: globe, region, map,
  chase. `npm run bench`, `bench:ab` and `bench:compare` drive it from the
  command line; on a phone, open the URL and copy the JSON.
- **Golden motion test (#68).** `tests/motion-golden.test.ts` replays a fixed
  set of reports (28 aircraft over 7 minutes, with a dropout, a 30 km jump,
  an antimeridian crossing and missing fields) and checks every drawn
  position within 1 m against a committed fixture. Every later step had to
  pass it unchanged. That made it safe to rewrite the math for speed.

**Baseline** (p50, ms):

| Stage | 1k | 5k | 10k |
| --- | ---: | ---: | ---: |
| frame | 2.46 | 6.14 | 9.44 |
| model.frame | 1.47 | 4.43 | 6.98 |
| convert | 0.20 | 0.43 | 0.79 |
| instances | 0.20 | 0.53 | 0.76 |
| map (map view) | 1.31 | 2.62 | 4.22 |

**Why it matters.** Without a repeatable load, a 10 % change is invisible
under the noise. Every result below is an A/B on this load, interleaved
(A, B, A, B, …) so that heat and background work hit both sides alike.

## P-2.1: one Earth, one frame conversion (#69)

**Problem.** The code had five Earth radii (6 371 000 m in the motion code,
6 371 008.8 m on the server, two more in the camera code, one in the trace
path) and two coordinate frames. The motion model works in z-up unit
vectors; three.js is y-up. Each frame converted every aircraft from its
unit vector to latitude/longitude and back to a vector: about 6 trig calls
per aircraft per frame for nothing.

**Change.**

- One radius per language, the IUGG mean radius 6 371 008.8 m:
  `client/src/domain/earth.ts` and one Rust constant. (P-3 later made the
  server take its constant from the Rust motion kernel, so the server and
  the WebAssembly kernel share it in code; a client test checks the
  TypeScript copy.)
- Motion space to three.js space is a fixed axis swap,
  `(x, y, z) → (x, z, −y)`, with no trigonometry (`globePoint`).
- Duplicate unit-vector and distance helpers in the trace path now use
  `motion/geo.ts`.

**Result.** `convert` −15 % to −29 % across fleet sizes; the whole frame did
not change beyond noise. The golden test passed unchanged: the new radius
moved positions by at most 0.026 m. The point of this step was correctness
and a cleaner base for the next ones.

## P-2.2: no allocation per aircraft per frame (#70)

**Problem.** At 10k aircraft the model allocated about 4.6 KB per aircraft
per frame: `[x, y, z]` tuples in every geo helper, a `TangentPlane` per
segment, one `DrawState` object per aircraft, and then a new `Map` of all
of them in `LiveSource`. The garbage collector ran constantly.

**Change.**

- `MotionModel.draw()` writes every aircraft into one reused
  **struct of arrays**, `MotionFrame`: one `Float64Array` per field
  (`pos`, `vel`, `alt`, `heading`, …) and a fixed slot per aircraft. The
  same object comes back on every call; it grows only when the fleet grows.
- The geo and curve helpers got **out-parameter** versions
  (`greatCircleTo(out, …)`) that write into scratch arrays.
- **No `Math.hypot`.** V8's `Math.hypot` allocated on every call; it was the
  largest source of garbage left. `Math.sqrt(x*x + y*y + z*z)` is enough
  for unit vectors and velocities.
- **Lazy latitude/longitude.** The globe never needs them, so they are
  computed only when a card, the map or search reads them (getters).
  `instances` takes the east direction from the globe point instead.

**Result.** Frame 9.31 → 6.56 ms (−30 %); `model.frame` 7.04 → 3.81 ms
(−46 %). In a 40 s CPU profile, GC time fell from 1376 ms to 61 ms. Every
view got faster at every fleet size (−17 % to −47 %).

**Cost.** `instances` got 34 % slower and `map` 24 % slower. The map cost was
expected (lat/lon moved there); the `instances` cost was explained in P-2.4.

## P-2.3: cache the curve per segment (#71)

**Problem.** Between two reports an aircraft follows a cubic Hermite curve in
a tangent plane. The plane, the projected end points and tangents, and the
cubic's coefficients depend only on the two reports, which change every
30 s or so. The code rebuilt all of them for every aircraft on every frame.

**Change.** A `SegmentCache`: per-slot typed arrays (26 floats a slot) with
the plane, the power-form cubic coefficients for x, y and altitude, and the
vertical-rate slope. The key is the segment's two report times, so a new
report or a segment switch rebuilds the slot by itself; slot reuse, a track
restart and a config change clear it. A frame now does a key check, a
polynomial evaluation and the map back to the sphere.

**Result.** Frame 6.56 → 5.74 ms (−12 %); `model.frame` 3.90 → 2.85 ms
(−27 %). Positions differ from before by at most 1.1e-9 m (power form
instead of the Hermite basis); the golden test passed unchanged.

## P-2.4: instance matrices straight from the buffers (#72)

**Problem.** The two marker passes still made one `Position` object and one
`unit` array per aircraft per frame, because the scene asked each `Flight`
for its position.

**Change.** A live source exposes its `MotionFrame` arrays to the scene
(`FleetFrame`). The new `GlobeJets` reads unit vectors, altitudes and
headings from them and writes matrices into the instance buffer: no object
per aircraft, no lat/lon. The screen-cell set (one aircraft per cell)
became an allocation-free `CellSet`, and only the used part of the
instance buffer is uploaded (`addUpdateRange`). The simulation and scrubbed
aircraft keep the generic path.

**Result.** Frame 5.81 → 5.29 ms (−9 %); `instances` 1.16 → 0.13 ms (−88 %);
`convert` 0.64 → 0.27 ms (−57 %).

**The P-2.2 puzzle** [inferred, no GC trace]: `instances` had allocated a
little every frame (`Set.clear()`, `length = 0`, `push`). Each small
allocation could start a young-generation GC, which then had to copy the
10k position objects that `convert` had just made. P-2.2 removed the big
allocations from `model.frame`, so the GCs moved into `instances`. With
both gone, `instances` is almost free.

**Open.** `model.frame` got 18 % slower in this step although its code did
not change. The cause is unknown (cache effects or GC moving are guesses).

## P-2.6: the frame cap (#73)

**Problem.** The render loop drew at most every 30 ms (30 fps). The cap came
in with the first Svelte viewport; no comment, issue or doc gave a reason.
After P-2.2 to P-2.4 a frame cost about 5 ms, so the cap wasted most of
each frame's budget.

**Change.** One place decides the rate, `rendering/frame-pacer.ts`. It
draws on every animation frame while the p95 cost of the last 60 frames is
at most 10 ms (60 % of a 16.7 ms frame). Above that, it caps to 30 fps; it
goes back below 6.7 ms (hysteresis, so it does not flap). `FULL_GAP_MS =
12` means a 120 Hz screen still gets 60 fps (every second animation frame).
`?fps=30` and `?fps=60` force a rate, for tests and phones.

**Result.** 30 → 60 fps at every fleet size (frame interval 33.5 → 16.8 ms),
with 0 dropped frames. The per-frame cost also fell (5.27 → 4.21 ms) though
no stage changed [guess: higher CPU clocks at the higher rate]. At 10k the
p95 stayed at 4.7 ms, so the M4 Pro never capped.

## P-2.5: the motion model in a Web Worker (#74)

**Problem.** After P-2.4, `model.frame` (about 2.8 ms) was most of the globe
frame, and it is pure math on typed arrays: a natural fit for another core.

**Change.**

- The model (ingest and draw) runs in a module worker. The main thread keeps
  the poller and the store, sends each poll's changes as one packed
  `Float64Array` batch, and reads finished frames.
- **Ping-pong buffers.** `MotionFrame` keeps every field in one
  `ArrayBuffer`. Two buffers circulate: the main thread reads one while the
  worker fills the other, and both directions *transfer* the buffer, so
  nothing is copied. (SharedArrayBuffer was rejected: it needs COOP/COEP
  headers, which can break the third-party map tiles.)
- **Prediction.** Each frame uses the newest finished worker frame, then
  asks for the next one at "now plus one frame interval" (a running mean),
  so the drawn positions are at most about one frame old (`model.age`).
- The slot table (which aircraft owns which slot) travels with each frame as
  a versioned diff. `?motion=main` keeps the old path; if the worker is
  missing, errors or stalls, the app falls back to the main thread.

**Result** (same build, interleaved, 10k):

| | main thread | worker |
| --- | ---: | ---: |
| frame (main thread) | 4.24 | 2.08 |
| model.frame (main thread) | 2.77 | 0.00 |
| model.worker (worker's draw) | — | 3.30 |
| model.age p50 | 0 | 0.22 |
| map (map view) | 4.48 | 5.25 |

The main thread's frame halved (−44 % at 5k, −39 % at 1k). On the M4 Pro
both modes already held 60 fps, so the gain is headroom; phones, where the
main thread is the limit, should gain more [inferred, not measured].

**Cost.** The worker's draw (3.3 ms) costs more than the main-thread draw
did (2.8 ms), and `map` got about 1 ms slower [guess: reading memory another
core just wrote]. Total CPU work went up; main-thread work went down.

## P-3: the motion kernel in Rust/WebAssembly

**Idea.** The worker's draw is now the biggest single cost (3.3 ms at 10k on
the M4 Pro), and it is a tight loop over typed arrays. Could WebAssembly do
it faster? And the server is already Rust: one crate could hold the
geodesy for both, so "one Earth radius" is enforced by the code.

**Change.**

- `server/motion-kernel`, a workspace crate: a port of
  `client/src/motion/{geo,curve,model}.ts` with the same names and the same
  operation order, so it draws the same positions. It exports plain
  `extern "C"` functions (no wasm-bindgen); results that do not fit one
  number stay in the kernel's memory and the exports return their address.
  The build is 53 KB (`profile.wasm`: LTO, one codegen unit, abort on
  panic).
- `WasmMotionModel` (`client/src/motion/wasm/kernel.ts`) has the same
  interface as `MotionModel`. Ids and the slot table stay in TypeScript;
  the kernel knows aircraft by slot. Each draw copies the kernel's frame
  into the `MotionFrame` buffer, so the ping-pong transfer is unchanged.
- `?motion=wasm` selects it in the worker. Only the worker downloads the
  module, and only in this mode. The JavaScript worker stays the default.
- The server's `EARTH_RADIUS_M` now comes from the crate.

**Correctness.** The golden test runs both models against the same fixture.
A second test runs both on 300 benchmark aircraft for 150 s, with removals
and slot reuse, and compares every field of every frame: over 406 300
aircraft-frames, positions differ by at most 3.3e-16 (unit vector; about
2 nm on the Earth), altitude and opacity are identical.

**Result.** Measured only on the dev box so far: a DigitalOcean VM with
2 cores and 4 GB, Chrome for Testing 160 headless, drawing with SwiftShader
(software, on the same 2 cores). These numbers do not compare with the
M4 Pro numbers above; only the A/B within each table counts.

The worker's draw time, `npm run bench -- --vary motion=worker,wasm`, 5
interleaved runs each, one build (ede35cc):

| Fleet | `model.worker` p50, JS → WASM | Δ p50 | p95, JS → WASM | Δ p95 |
| --- | --- | ---: | --- | ---: |
| 1k | 0.89 → 0.50 | −44 % | 2.61 → 1.38 | −47 % |
| 5k | 6.27 → 4.11 | −35 % | 11.90 → 7.54 | −37 % |
| 10k | 16.38 → 8.35 | −49 % | 28.93 → 12.67 | −56 % |

The same draw without a browser or rendering (`npm run bench:kernel` on the
dev box: Node 24, the benchmark fleet, 60 draws a second for 30 s after a
45 s warm-up, 5 alternating repeats, medians):

| Fleet | draw p50, JS → WASM | Δ p50 | p95, JS → WASM | Δ p95 |
| --- | --- | ---: | --- | ---: |
| 1k | 0.61 → 0.41 | −33 % | 0.83 → 0.50 | −40 % |
| 5k | 4.42 → 2.41 | −45 % | 6.44 → 2.94 | −54 % |
| 10k | 7.70 → 4.77 | −38 % | 12.03 → 6.00 | −50 % |

So the kernel draws in about half to two thirds of the time, including the
copy out of WebAssembly memory, and its worst frames gain the most. That is
more than expected: tight typed-array loops are where JavaScript engines
are strongest. [guess] The gain comes from fixed `f64` types with no
deoptimization, no heap numbers, and data kept together per aircraft
(`Track`, `Segment`) instead of spread over many arrays.

On the main thread nothing changes beyond noise: the draw was already off
it. On this box the whole frame is dominated by software rendering (frame
interval about 300 ms), so `frame`, `map` and `model.age` here say little.

**Cost.** One 53 KB module (21 KB gzipped), fetched only with
`?motion=wasm`. Every client build, `npm test` and `npm run dev` now need
`cargo` and the `wasm32-unknown-unknown` target; CI's client job installs
the pinned toolchain. Two implementations of the motion model must change
together; the equality test enforces it.

**Still to measure.** The M4 Pro and an iPhone:
`/?bench=1&motion=worker` against `/?bench=1&motion=wasm`, or
`npm run bench -- --vary motion=worker,wasm` on the Mac. Whether WASM
becomes the default depends on those numbers; until then the JavaScript
worker stays the default.

## Lessons

- **Measure on a fixed load, A/B, interleaved.** Every step above was
  decided on `bench:ab` numbers, and the surprises (P-2.2's slower
  `instances`, P-2.6's cheaper stages) showed up only because the load
  was fixed.
- **Allocation was the biggest cost**, not arithmetic. P-2.2 and P-2.4 won
  more than any change to the math, mostly by starving the garbage
  collector.
- **Don't recompute what only changes per report** (P-2.3), and **don't
  convert to coordinates nobody reads** (P-2.1, P-2.2's lazy lat/lon).
- **Moving work to another core helps the thread that matters**, but costs
  total work (P-2.5).
- **A golden test makes rewrites safe.** Every step had to reproduce the
  same positions within 1 m; P-3 within nanometres.

## Reproduce

From `client/` (see [client/README.md](../client/README.md#benchmark)):

```sh
npm run bench                                # this tree, 5 runs, 1k/5k/10k
npm run bench:ab -- <baseRef>                # a commit against this tree
npm run bench -- --vary motion=worker,wasm   # two modes, one build
```

On a phone or in Safari, open `/?bench=1&label=<name>` (add
`&motion=wasm` or `&motion=worker`), wait about 4 minutes, and press
**Copy JSON**; `npm run bench:compare -- a.json b.json` compares two results.
