// The benchmark, driven from the command line: runs the in-app benchmark
// (`?bench=1`, src/bench/) in Chrome N times, prints a markdown table and
// optionally writes every result as JSON. See client/README.md ("Benchmark").
//
//   npm run bench -- [--url <url>] [--runs N] [--fleet 1000,5000,10000]
//                    [--out file.json] [--label text] [--headed]
//                    [--warmup s] [--phase s] [--settle s] [--mapWait s]
//                    [--poll s] [--seed n]
//
// Without --url it builds the current tree and serves it locally.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLIENT,
  RUN_OPTIONS,
  baselineTable,
  build,
  commitOf,
  machine,
  parseArgs,
  runOnce,
  serve,
} from "./bench-lib.mjs";

const o = parseArgs(
  process.argv.slice(2),
  { ...RUN_OPTIONS, url: "", out: "" },
  ["headed"],
);
let server, tmp;
try {
  let url = o.url;
  if (!url) {
    tmp = mkdtempSync(path.join(os.tmpdir(), "sky-karen-bench-"));
    build(CLIENT, path.join(tmp, "dist"), commitOf(CLIENT));
    server = await serve(path.join(tmp, "dist"));
    url = server.url;
  }
  const runs = [];
  for (let i = 0; i < Number(o.runs); i++) {
    console.error(`Run ${i + 1} of ${o.runs} on ${url} …`);
    runs.push(await runOnce(url, o));
  }
  const results = { tool: "sky-karen-bench", url, machine: machine(), runs };
  if (o.out) {
    writeFileSync(o.out, JSON.stringify(results, null, 2) + "\n");
    console.error(`Wrote ${o.out}`);
  }
  console.log(baselineTable(results));
} finally {
  await server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
