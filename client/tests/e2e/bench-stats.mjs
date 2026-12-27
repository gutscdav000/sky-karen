// The frame-time check of the statistics dashboard (F-24): one build, run with
// the dashboard closed, on Global and on Map region, interleaved. Fails if the
// open dashboard makes the interval between frames longer (bench-verdict.mjs).
// The interval, not the stages: the dashboard works between frames.
//
//   npm run bench:stats -- [--runs N] [--fleet 10000] [--out file.json] …
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLIENT,
  RUN_OPTIONS,
  abTable,
  build,
  commitOf,
  machine,
  parseArgs,
  runOnce,
  serve,
  summarize,
} from "./bench-lib.mjs";
import { frameTimeRegressions } from "./bench-verdict.mjs";

const o = parseArgs(
  process.argv.slice(2),
  // Polls are frequent, so that each phase has several refreshes. A fixed
  // frame rate: the adaptive cap would hide or double a difference.
  { ...RUN_OPTIONS, fleet: "10000", poll: "3", fps: "60", out: "" },
  ["headed"],
);
const tmp = mkdtempSync(path.join(os.tmpdir(), "sky-karen-bench-stats-"));
let server;
try {
  build(CLIENT, path.join(tmp, "dist"), commitOf(CLIENT));
  server = await serve(path.join(tmp, "dist"));
  const results = ["closed", "global", "region"].map((stats) => ({
    tool: "sky-karen-bench",
    variant: `stats=${stats}`,
    stats,
    machine: machine(),
    runs: [],
  }));
  for (let i = 0; i < Number(o.runs); i++)
    for (const r of results) {
      console.error(`Run ${i + 1} of ${o.runs}: ${r.variant} …`);
      r.runs.push(await runOnce(server.url, { ...o, stats: r.stats }));
    }
  if (o.out) writeFileSync(o.out, JSON.stringify(results, null, 2) + "\n");
  const intervals = (r) =>
    new Map([...summarize(r)].map(([n, s]) => [n, s.stages["frame.interval"]]));
  const [closed, ...open] = results;
  for (const r of open) {
    console.log(abTable(closed, r, [closed.variant, r.variant]) + "\n");
    const slower = frameTimeRegressions(intervals(closed), intervals(r));
    console.log(
      slower.length
        ? `FAIL ${r.variant}: ${slower.join("; ")}\n`
        : `PASS ${r.variant}: no longer frame interval than closed\n`,
    );
    if (slower.length) process.exitCode = 1;
  }
} finally {
  await server?.close();
  rmSync(tmp, { recursive: true, force: true });
}
