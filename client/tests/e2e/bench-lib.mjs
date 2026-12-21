// Shared code of the benchmark commands (bench.mjs, bench-ab.mjs,
// bench-compare.mjs): build and serve the app, drive the in-app benchmark
// (`?bench=1`, src/bench/) in Chrome, and turn results into markdown tables.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preview } from "vite";
import { launchBrowser } from "./harness.mjs";

export const CLIENT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * The frame stages of telemetry/frames.ts, the gap between frames, then the
 * motion worker's draw time and the age of the positions drawn.
 */
export const STAGES = [
  "frame",
  "model.frame",
  "convert",
  "instances",
  "overlay",
  "map",
  "render",
  "other",
  "frame.interval",
  "model.worker",
  "model.age",
];

/** The run options every command takes, with their defaults. */
export const RUN_OPTIONS = {
  runs: "5",
  fleet: "1000,5000,10000",
  label: "",
  warmup: "",
  phase: "",
  settle: "",
  mapWait: "",
  poll: "",
  seed: "",
  fps: "",
  motion: "",
};

/**
 * `--name value` and `--flag` arguments into an object, with `defaults`;
 * the rest are `positional`. An unknown option throws.
 */
export function parseArgs(argv, defaults, flags = []) {
  const out = { ...defaults, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out.positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (flags.includes(name)) out[name] = true;
    else if (name in defaults && i + 1 < argv.length) out[name] = argv[++i];
    else throw new Error(`unknown or incomplete option: ${a}`);
  }
  return out;
}

/** The page query of a run: benchmark mode with the given options. */
export function benchQuery(o) {
  const q = new URLSearchParams({ bench: "1", fleet: o.fleet });
  for (const k of [
    "label",
    "warmup",
    "phase",
    "settle",
    "mapWait",
    "poll",
    "seed",
    "fps",
    "motion",
  ])
    if (o[k] !== "" && o[k] !== undefined) q.set(k, String(o[k]));
  return `?${q}`;
}

/** The longest a run can take, in ms, with the app's defaults for unset options. */
function runLimitMs(o) {
  const n = o.fleet.split(",").length;
  const num = (v, d) => (v === "" || v === undefined ? d : Number(v));
  const perFleet =
    num(o.warmup, 20) +
    2 * num(o.poll, 10) +
    10 +
    4 * (num(o.settle, 2) + num(o.phase, 10) + 5) +
    num(o.mapWait, 8);
  return (n * perFleet + 120) * 1000;
}

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The commit of a tree, with `-dirty` if it has uncommitted changes. */
export function commitOf(cwd) {
  const sha = git(cwd, "rev-parse", "--short=12", "HEAD");
  return git(cwd, "status", "--porcelain").length ? `${sha}-dirty` : sha;
}

export { git };

/**
 * Builds the client in `clientDir` into `outDir`, stamped with `commit`.
 * A tree with the WebAssembly motion kernel (an `npm run wasm` script)
 * builds the kernel first; that needs cargo (see client/README.md).
 */
export function build(clientDir, outDir, commit) {
  const vite = path.join(CLIENT, "node_modules/vite/bin/vite.js");
  console.error(`Building ${commit} …`);
  const pkg = JSON.parse(
    readFileSync(path.join(clientDir, "package.json"), "utf8"),
  );
  if (pkg.scripts?.wasm) {
    const w = spawnSync("npm", ["run", "--silent", "wasm"], {
      cwd: clientDir,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (w.status !== 0)
      throw new Error(`the motion kernel build in ${clientDir} failed`);
  }
  const r = spawnSync(
    process.execPath,
    [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
    {
      cwd: clientDir,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, VITE_COMMIT: commit },
    },
  );
  if (r.status !== 0) throw new Error(`the build in ${clientDir} failed`);
}

/** Serves a built app; returns its URL and a close function. */
export async function serve(outDir) {
  if (!existsSync(path.join(outDir, "index.html")))
    throw new Error(`no build in ${outDir}`);
  const server = await preview({
    configFile: false,
    root: outDir,
    build: { outDir },
    preview: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  return { url: server.resolvedUrls.local[0], close: () => server.close() };
}

/** Chrome with the GPU on, and no throttling of a busy page. */
export function launch(headed = false) {
  const args = [
    "--ignore-gpu-blocklist",
    "--enable-gpu",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    ...(process.platform === "darwin" ? ["--use-angle=metal"] : []),
  ];
  return launchBrowser(args, { headless: !headed });
}

/** Runs the in-app benchmark once on `url`; returns its result, with the GPU. */
export async function runOnce(url, options) {
  const browser = await launch(options.headed);
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(new URL(benchQuery(options), url).href);
    try {
      await page.waitForFunction(
        () => window.skyKarenBench !== undefined,
        null,
        {
          timeout: 30000,
        },
      );
    } catch {
      throw new Error(
        `${url} has no benchmark mode (no window.skyKarenBench): is it older than the benchmark?`,
      );
    }
    await page.waitForFunction(
      () => window.skyKarenBench.state !== "running",
      null,
      { timeout: runLimitMs(options), polling: 1000 },
    );
    const out = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return {
        state: window.skyKarenBench.state,
        error: window.skyKarenBench.error,
        result: window.skyKarenBench.result,
        gpu: gl
          ? gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
          : "none",
      };
    });
    if (out.state !== "done") throw new Error(`benchmark failed: ${out.error}`);
    return { ...out.result, gpu: out.gpu, browser: browser.version(), errors };
  } finally {
    await browser.close();
  }
}

/** Where the numbers came from: this machine. */
export function machine() {
  return {
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
  };
}

/** A results file, or a single result copied from the page ("Copy JSON"). */
export function asResults(json) {
  return Array.isArray(json.runs) ? json : { runs: [json] };
}

const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return undefined;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;

/**
 * Per fleet: each stage's p50 and p95 (the mean over the phases where it
 * ran, per run, then the median over runs), dropped frames (the median of
 * each run's sum over phases), and the heap (median of the largest).
 * Also per fleet × phase: the median frame p50 and p95.
 */
export function summarize(results) {
  const { runs } = asResults(results);
  const fleets = [
    ...new Set(runs.flatMap((r) => r.phases.map((p) => p.fleet))),
  ];
  const out = new Map();
  for (const fleet of fleets) {
    const per = runs.map((r) => r.phases.filter((p) => p.fleet === fleet));
    const stages = {};
    for (const stage of STAGES)
      stages[stage] = Object.fromEntries(
        ["p50", "p95"].map((q) => [
          q,
          median(
            per.map((phases) =>
              mean(
                phases
                  .map((p) => p[`${stage}.${q}_ms`])
                  .filter((v) => typeof v === "number"),
              ),
            ),
          ),
        ]),
      );
    const phases = {};
    for (const name of [...new Set(per.flat().map((p) => p.phase))])
      phases[name] = {
        p50: median(
          per.map((ps) => ps.find((p) => p.phase === name)?.["frame.p50_ms"]),
        ),
        p95: median(
          per.map((ps) => ps.find((p) => p.phase === name)?.["frame.p95_ms"]),
        ),
        view: per.flat().find((p) => p.phase === name)?.view ?? "",
      };
    out.set(fleet, {
      stages,
      phases,
      dropped: median(
        per.map((ps) => ps.reduce((s, p) => s + (p["frames.dropped"] ?? 0), 0)),
      ),
      frames: median(
        per.map((ps) => ps.reduce((s, p) => s + (p.frames ?? 0), 0)),
      ),
      heap: median(
        per.map((ps) => {
          const h = ps.map((p) => p["heap.used_mb"]).filter(Number.isFinite);
          return h.length ? Math.max(...h) : undefined;
        }),
      ),
    });
  }
  return out;
}

const ms = (v) => (v === undefined ? "—" : v.toFixed(2));
const fleetName = (n) => (n % 1000 === 0 ? `${n / 1000}k` : String(n));
const delta = (a, b) =>
  a === undefined || b === undefined || a === 0
    ? "—"
    : `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`;

/** One line about each distinct build, browser and machine in `results`. */
export function describe(results) {
  const { runs, machine: m } = asResults(results);
  const r = runs[0] ?? {};
  const parts = [
    `${runs.length} run${runs.length === 1 ? "" : "s"}`,
    `build ${[...new Set(runs.map((x) => x.build))].join(", ")}`,
    r.label ? `label ${r.label}` : undefined,
    r.motion
      ? `motion ${[...new Set(runs.map((x) => x.motion))].join(", ")}`
      : undefined,
    r.browser ? `Chrome ${r.browser}` : r.userAgent,
    r.gpu ? `GPU ${r.gpu}` : undefined,
    m
      ? `${m.cpu} (${m.cores} cores, ${m.memoryGb} GB), ${m.platform}`
      : undefined,
    `${r.viewport}@${r.devicePixelRatio}x`,
    `seed ${r.seed}, warm-up ${r.warmupS} s, phase ${r.phaseS} s, poll ${r.pollS} s`,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** The baseline table of one set of results: stages × fleets. */
export function baselineTable(results) {
  const s = summarize(results);
  const fleets = [...s.keys()];
  const lines = [
    `Medians over runs, in ms. Per run, each stage's p50/p95 is the mean over the phases where it ran.`,
    `${describe(results)}`,
    "",
    `| stage | ${fleets.map((f) => `${fleetName(f)} p50 | ${fleetName(f)} p95`).join(" | ")} |`,
    `| --- | ${fleets.map(() => "---: | ---:").join(" | ")} |`,
  ];
  for (const stage of STAGES) {
    if (fleets.every((f) => s.get(f).stages[stage].p50 === undefined)) continue;
    lines.push(
      `| ${stage} | ${fleets
        .map(
          (f) =>
            `${ms(s.get(f).stages[stage].p50)} | ${ms(s.get(f).stages[stage].p95)}`,
        )
        .join(" | ")} |`,
    );
  }
  lines.push(
    `| dropped frames | ${fleets.map((f) => `${s.get(f).dropped} of ${s.get(f).frames} |`).join(" ")}`,
    `| heap MB (Chrome) | ${fleets.map((f) => `${s.get(f).heap ?? "—"} |`).join(" ")}`,
    "",
    `| fleet | phase | view | frame p50 | frame p95 |`,
    `| --- | --- | --- | ---: | ---: |`,
  );
  for (const f of fleets)
    for (const [phase, v] of Object.entries(s.get(f).phases))
      lines.push(
        `| ${fleetName(f)} | ${phase} | ${v.view} | ${ms(v.p50)} | ${ms(v.p95)} |`,
      );
  return lines.join("\n");
}

/** The A/B table: base vs candidate, per fleet and stage, with the change in %. */
export function abTable(base, candidate, names = ["base", "candidate"]) {
  const a = summarize(base),
    b = summarize(candidate);
  const fleets = [...a.keys()].filter((f) => b.has(f));
  const [an, bn] = names;
  const lines = [
    `Medians over runs, in ms. Per run, each stage's p50/p95 is the mean over the phases where it ran. Negative Δ is faster.`,
    `- ${an}: ${describe(base)}`,
    `- ${bn}: ${describe(candidate)}`,
    "",
    `| fleet | stage | p50 ${an} | p50 ${bn} | Δ p50 | p95 ${an} | p95 ${bn} | Δ p95 |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ];
  for (const f of fleets) {
    for (const stage of STAGES) {
      const x = a.get(f).stages[stage],
        y = b.get(f).stages[stage];
      if (x.p50 === undefined && y.p50 === undefined) continue;
      lines.push(
        `| ${fleetName(f)} | ${stage} | ${ms(x.p50)} | ${ms(y.p50)} | ${delta(x.p50, y.p50)} | ${ms(x.p95)} | ${ms(y.p95)} | ${delta(x.p95, y.p95)} |`,
      );
    }
    const da = a.get(f).dropped,
      db = b.get(f).dropped;
    lines.push(
      `| ${fleetName(f)} | dropped frames | ${da} | ${db} | ${delta(da, db)} | | | |`,
    );
  }
  return lines.join("\n");
}
