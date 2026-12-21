// The benchmark, driven from the command line: runs the in-app benchmark
// (`?bench=1`, src/bench/) in Chrome N times, prints a markdown table and
// optionally writes every result as JSON. See client/README.md ("Benchmark").
//
//   npm run bench -- [--url <url>] [--runs N] [--fleet 1000,5000,10000]
//                    [--out file.json] [--label text] [--headed]
//                    [--warmup s] [--phase s] [--settle s] [--mapWait s]
//                    [--poll s] [--seed n] [--fps 30|60] [--motion main|worker|wasm]
//                    [--vary option=a,b]
//
// Without --url it builds the current tree and serves it locally. With
// `--vary option=a,b` (for example `--vary motion=worker,wasm`) it runs the
// one build with each value, interleaved (a, b, a, b, …), and prints the
// A/B table of a against b.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLIENT,
  RUN_OPTIONS,
  abTable,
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
  { ...RUN_OPTIONS, url: "", out: "", vary: "" },
  ["headed"],
);
const vary = parseVary(o.vary);
let server, tmp;
try {
  let url = o.url;
  if (!url) {
    tmp = mkdtempSync(path.join(os.tmpdir(), "sky-karen-bench-"));
    build(CLIENT, path.join(tmp, "dist"), commitOf(CLIENT));
    server = await serve(path.join(tmp, "dist"));
    url = server.url;
  }
  const variants = vary
    ? vary.values.map((v) => ({ name: `${vary.key}=${v}`, [vary.key]: v }))
    : [{ name: "" }];
  const runs = variants.map(() => []);
  for (let i = 0; i < Number(o.runs); i++)
    for (const [k, v] of variants.entries()) {
      console.error(
        `Run ${i + 1} of ${o.runs}${v.name && `: ${v.name}`} on ${url} …`,
      );
      runs[k].push(await runOnce(url, { ...o, ...v }));
    }
  const results = variants.map((v, k) => ({
    tool: "sky-karen-bench",
    url,
    ...(v.name && { variant: v.name }),
    machine: machine(),
    runs: runs[k],
  }));
  if (o.out) {
    const out = vary ? results : results[0];
    writeFileSync(o.out, JSON.stringify(out, null, 2) + "\n");
    console.error(`Wrote ${o.out}`);
  }
  console.log(
    vary
      ? abTable(
          results[0],
          results[1],
          variants.map((v) => v.name),
        )
      : baselineTable(results[0]),
  );
} finally {
  await server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

/** `option=a,b` into the run option and its two values. */
function parseVary(spec) {
  if (!spec) return undefined;
  const [key, list = ""] = spec.split("=");
  const values = list.split(",").filter(Boolean);
  if (!(key in RUN_OPTIONS) || key === "runs" || values.length !== 2)
    throw new Error(`--vary takes option=a,b with a run option, not ${spec}`);
  return { key, values };
}
