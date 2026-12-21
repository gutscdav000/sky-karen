// Compares two saved benchmark results (from `npm run bench -- --out`, or
// one result copied with "Copy JSON" on a phone): prints the A/B table.
//
//   npm run bench:compare -- base.json candidate.json
import { readFileSync } from "node:fs";
import path from "node:path";
import { abTable } from "./bench-lib.mjs";

const files = process.argv.slice(2);
if (files.length !== 2) {
  console.error("usage: npm run bench:compare -- base.json candidate.json");
  process.exit(2);
}
const [a, b] = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
console.log(
  abTable(
    a,
    b,
    files.map((f) => path.basename(f, ".json")),
  ),
);
