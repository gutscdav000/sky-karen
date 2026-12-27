// The generated tables of the statistics (F-24) are current, so the server
// and the client count with the same taxonomy, bands and countries.
// Fix a stale file with `npm run gen:stats`.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error: a plain script, without types
import { statsTables } from "../scripts/stats-tables.mjs";
import { loadCountryAt } from "../src/features/stats/countries.ts";

test("the generated tables match the taxonomy and the atlas", () => {
  for (const [path, text] of Object.entries<string>(statsTables()))
    expect(
      readFileSync(new URL(`../../${path}`, import.meta.url), "utf8") === text,
      `${path} is stale: run \`npm run gen:stats\``,
    ).toBe(true);
}, 60_000);

test("a country comes from the position, and none over sea", async () => {
  const countryAt = await loadCountryAt();
  // The same places as in server/tests/stats.rs.
  const places: [number, number, string | undefined][] = [
    [50.03, 8.56, "Germany"],
    [39.1, -98.5, "United States of America"],
    [-17.8, 178.0, "Fiji"],
    [67.0, 179.0, "Russia"],
    [66.5, -174.0, "Russia"],
    [62.0, 100.0, "Russia"],
    [-90, -180, "Antarctica"],
    [52.2, -41.3, undefined],
    [90, 180, undefined],
    [0, 0, undefined],
  ];
  for (const [lat, lon, name] of places)
    expect(countryAt(lat, lon), `${lat}, ${lon}`).toBe(name);
});
