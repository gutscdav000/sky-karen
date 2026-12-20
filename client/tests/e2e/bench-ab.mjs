// A/B benchmark of two builds on this machine: <baseRef> (built in a
// temporary git worktree) against the current tree, run interleaved
// (A, B, A, B, …) so drift in the machine's state hits both alike.
//
//   npm run bench:ab -- <baseRef> [--runs N] [--fleet …] [--out file.json]
//                       [--label text] [--headed] [--warmup s] [--phase s] …
//
// Prints the A/B table (medians of each stage's p50 and p95 per fleet).
// The base must have the benchmark mode too.
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  CLIENT,
  RUN_OPTIONS,
  abTable,
  build,
  commitOf,
  git,
  machine,
  parseArgs,
  runOnce,
  serve,
} from "./bench-lib.mjs";

const o = parseArgs(process.argv.slice(2), { ...RUN_OPTIONS, out: "" }, [
  "headed",
]);
const [baseRef] = o.positional;
if (!baseRef) {
  console.error("usage: npm run bench:ab -- <baseRef> [--runs N] [--fleet …]");
  process.exit(2);
}
const root = git(CLIENT, "rev-parse", "--show-toplevel");
const baseSha = git(root, "rev-parse", "--short=12", `${baseRef}^{commit}`);
const tmp = mkdtempSync(path.join(os.tmpdir(), "sky-karen-ab-"));
const worktree = path.join(tmp, "base");
const servers = [];
let added = false;
const cleanup = () => {
  if (added)
    spawnSync("git", ["worktree", "remove", "--force", worktree], {
      cwd: root,
    });
  rmSync(tmp, { recursive: true, force: true });
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
try {
  git(root, "worktree", "add", "--detach", worktree, baseSha);
  added = true;
  const baseClient = path.join(worktree, "client");
  // The same lock file: share the installed dependencies.
  const lock = (dir) =>
    readFileSync(path.join(dir, "package-lock.json"), "utf8");
  if (lock(baseClient) === lock(CLIENT))
    symlinkSync(
      path.join(CLIENT, "node_modules"),
      path.join(baseClient, "node_modules"),
    );
  else {
    console.error(`Installing the dependencies of ${baseRef} …`);
    const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], {
      cwd: baseClient,
      stdio: "inherit",
    });
    if (r.status !== 0) throw new Error("npm ci failed in the base worktree");
  }
  build(baseClient, path.join(tmp, "dist-base"), baseSha);
  build(CLIENT, path.join(tmp, "dist-candidate"), commitOf(CLIENT));
  const base = await serve(path.join(tmp, "dist-base"));
  servers.push(base);
  const candidate = await serve(path.join(tmp, "dist-candidate"));
  servers.push(candidate);
  const runs = { base: [], candidate: [] };
  for (let i = 0; i < Number(o.runs); i++)
    for (const [name, s] of [
      ["base", base],
      ["candidate", candidate],
    ]) {
      console.error(`Run ${i + 1} of ${o.runs}: ${name} …`);
      runs[name].push(await runOnce(s.url, o));
    }
  const m = machine();
  const results = {
    base: {
      tool: "sky-karen-bench",
      ref: baseRef,
      machine: m,
      runs: runs.base,
    },
    candidate: {
      tool: "sky-karen-bench",
      ref: "working tree",
      machine: m,
      runs: runs.candidate,
    },
  };
  if (o.out) {
    writeFileSync(o.out, JSON.stringify(results, null, 2) + "\n");
    console.error(`Wrote ${o.out}`);
  }
  console.log(
    abTable(results.base, results.candidate, [
      `base (${baseRef})`,
      "candidate",
    ]),
  );
} finally {
  for (const s of servers) await s.close();
  cleanup();
}
