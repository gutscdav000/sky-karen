// Draw-only motion kernel benchmark: the JS MotionModel against the
// WebAssembly kernel on the benchmark fleet, in Node, with no browser and no
// rendering. It isolates the CPU and the engine from the page. Run it with
// `npm run bench:kernel` (builds the kernel first). Options: --runs N (5),
// --seconds S (30 measured per run), --fleet 1000,5000,10000.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const RUNS = Number(arg("runs", 5));
const SECONDS = Number(arg("seconds", 30));
const FLEETS = arg("fleet", "1000,5000,10000").split(",").map(Number);

const { SyntheticFleet } = await import(path.join(client, "src/bench/fleet.ts"));
const { MotionModel } = await import(path.join(client, "src/motion/model.ts"));
const { instantiateKernel, WasmMotionModel } = await import(
  path.join(client, "src/motion/wasm/kernel.ts")
);
const bytes = readFileSync(path.join(client, "src/motion/wasm/motion_kernel.wasm"));

const POLL_S = 10;
const T0 = 1_800_000_000;
const FPS = 60;
const WARM_S = 45; // past the draw delay, so most aircraft interpolate

async function run(kind, n) {
  const fleet = new SyntheticFleet(1);
  const model =
    kind === "js"
      ? new MotionModel({ nextPollS: POLL_S })
      : new WasmMotionModel(await instantiateKernel(bytes), { nextPollS: POLL_S });
  const times = [];
  let poll = 0;
  for (let f = 0; f <= (WARM_S + SECONDS) * FPS; f++) {
    const now = T0 + f / FPS;
    if (now >= T0 + poll * POLL_S + 0.3) {
      for (let i = 0; i < n; i++) {
        const r = fleet.report(i, fleet.reportTime(i, poll, POLL_S));
        model.ingest(fleet.id(i), { ...r, t: T0 + r.t }, now);
      }
      poll++;
    }
    const t = performance.now();
    model.draw(now);
    const ms = performance.now() - t;
    if (f >= WARM_S * FPS) times.push(ms);
  }
  times.sort((a, b) => a - b);
  const q = (p) => times[Math.floor(p * (times.length - 1))];
  return { p50: q(0.5), p95: q(0.95) };
}

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const pct = (a, b) => `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`;

console.log(`${os.cpus()[0]?.model ?? "?"} · ${os.platform()}/${os.arch()} · Node ${process.versions.node}`);
console.log(`${RUNS} runs per kind, interleaved, ${SECONDS} s measured at ${FPS} fps; medians in ms\n`);
console.log("| fleet | JS p50 | WASM p50 | Δ p50 | JS p95 | WASM p95 | Δ p95 |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const n of FLEETS) {
  const res = { js: { p50: [], p95: [] }, wasm: { p50: [], p95: [] } };
  for (let rep = 0; rep < RUNS; rep++)
    for (const kind of ["js", "wasm"]) {
      const r = await run(kind, n);
      res[kind].p50.push(r.p50);
      res[kind].p95.push(r.p95);
    }
  const [j50, w50, j95, w95] = [res.js.p50, res.wasm.p50, res.js.p95, res.wasm.p95].map(median);
  console.log(
    `| ${n / 1000}k | ${j50.toFixed(3)} | ${w50.toFixed(3)} | ${pct(j50, w50)} | ${j95.toFixed(3)} | ${w95.toFixed(3)} | ${pct(j95, w95)} |`,
  );
}
