// F-17: each row of the nearby list has its own line for the aircraft's type
// code and model name, from the data the candidate already has.
import { expect, test, vi } from "vitest";
import { render } from "svelte/server";
import type { Explorer } from "../src/state/explorer.svelte.ts";
import type { Candidate } from "../src/features/overhead/nearby.ts";
import type { Overhead } from "../src/features/overhead/overhead.svelte.ts";
import OverheadPanel from "../src/features/overhead/Overhead.svelte";

// Loading the whole icon library takes seconds; the rows have no icons.
vi.mock("@lucide/svelte", () => ({ Radar: () => {}, X: () => {} }));

const candidate = (icao24: string, c: Partial<Candidate> = {}): Candidate => ({
  icao24,
  callsign: icao24.toUpperCase(),
  onGround: false,
  distanceMi: 3,
  ...c,
});

/** The text of each line of each row, by aircraft. */
function rows(...candidates: Candidate[]): Record<string, string[]> {
  const { body } = render(OverheadPanel, {
    props: {
      app: {} as Explorer,
      overhead: {
        available: true,
        open: true,
        radiusMi: 25,
        view: { candidates, notes: [], behindS: 35 },
      } as unknown as Overhead,
    },
  });
  const found: Record<string, string[]> = {};
  for (const [, id, row] of body.matchAll(
    /<button data-icao24="(\w+)"[^>]*>([^]*?)<\/button>/g,
  ))
    found[id] = row
      .replace(/<!--[^]*?-->/g, "")
      .replace(/<(\w+) class="(?:line|where)[^>]*>|<b[^>]*>|<\/b>/g, "")
      .split(/<[^>]+>/)
      .map((text) => text.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  return found;
}

test("type and model have their own line, in their own aircraft's row", () => {
  const list = rows(
    candidate("aaa111", {
      operator: "Ryanair",
      typeCode: "B738",
      typeName: "Boeing 737-800",
    }),
    candidate("bbb222", { operator: "Lufthansa", typeCode: "A320" }),
  );
  expect(Object.keys(list)).toEqual(["aaa111", "bbb222"]);
  expect(list.aaa111).toContain("B738 · Boeing 737-800");
  expect(list.aaa111).toContain("Ryanair");
  expect(list.bbb222).toContain("A320");
  expect(list.bbb222).toContain("Lufthansa");
  expect(list.bbb222.join()).not.toContain("B738");
});

test.each([
  ["only a type", { typeCode: "B738" }, "B738"],
  ["only a model", { typeName: "Boeing 737-800" }, "Boeing 737-800"],
  ["the same value twice", { typeCode: "GLID", typeName: "Glid " }, "GLID"],
  ["an empty model", { typeCode: "B738", typeName: " " }, "B738"],
  ["neither", {}, "Aircraft type unknown"],
])("%s", (_, fields, line) => {
  const { aaa111 } = rows(candidate("aaa111", fields));
  expect(aaa111).toContain(line);
  expect(aaa111.join()).not.toMatch(/·|undefined/);
});
